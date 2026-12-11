-- 064: chat fixes from the December review. Re-runnable.
--  * chat_mark_read: the read mark only moves forward. Two devices reading at once (seq 10 and seq 8)
--    could set it back to 8 — the member row is now locked and the update guarded.
--  * chat_mark_delivered: the member rows are locked while the marks move, so two devices confirming at
--    once report each sender once.
--  * chat_react / chat_pin: refused in a read-only (archived) chat, like sending and editing.
--  * chat_trim: picks its batch once (files and deletes agree, ties broken by id) and keeps a thread whose
--    replies are still recent (deleting the root used to take yesterday's replies with it).
--  * chat_messages.reply_to: indexed (deleting a message sets the quotes of it to null).
--  * chat_attachments.drive_file_id: unique, so a retried upload finish never makes two rows for one file
--    (the orphan one would get its file deleted by the nightly trim). Existing duplicates without a
--    message are removed first.

create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language plpgsql as $$
declare v_old bigint; v_old_d bigint; v_new bigint;
begin
  select m.last_read_seq, m.last_delivered_seq, least(p_seq, c.last_seq) into v_old, v_old_d, v_new
  from chat_members m join chats c on c.id = m.chat_id where m.chat_id = p_chat and m.user_id = p_user
  for update of m;
  if not found then return null; end if;
  if v_new > v_old then
    update chat_members set last_read_seq = v_new, last_read_at = now(), last_delivered_seq = greatest(last_delivered_seq, v_new)
    where chat_id = p_chat and user_id = p_user and last_read_seq < v_new;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'read', v_new) on conflict do nothing;
    if v_new > v_old_d then
      insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'delivered', v_new) on conflict do nothing;
    end if;
    return v_new;
  end if;
  return v_old;
end $$;

create or replace function chat_mark_delivered(p_user uuid, p_chats uuid[], p_seqs bigint[]) returns jsonb language plpgsql as $$
declare v_out jsonb := '[]'::jsonb; r record; v_senders uuid[];
begin
  for r in
    select m.chat_id, m.last_delivered_seq as old, least(x.seq, c.last_seq) as new
    from unnest(p_chats, p_seqs) as x(chat_id, seq)
    join chat_members m on m.chat_id = x.chat_id and m.user_id = p_user
    join chats c on c.id = m.chat_id
    where least(x.seq, c.last_seq) > m.last_delivered_seq
    order by m.chat_id -- one lock order for every caller: two tabs sending the same chats never deadlock
    for update of m
  loop
    update chat_members set last_delivered_seq = r.new where chat_id = r.chat_id and user_id = p_user and last_delivered_seq < r.new;
    if not found then continue; end if;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (r.chat_id, p_user, 'delivered', r.new) on conflict do nothing;
    select coalesce(array_agg(distinct sender_id), '{}') into v_senders from chat_messages
    where chat_id = r.chat_id and seq > r.old and seq <= r.new and sender_id is not null and sender_id <> p_user;
    v_out := v_out || jsonb_build_object('chat_id', r.chat_id, 'seq', r.new, 'senders', to_jsonb(v_senders));
  end loop;
  return v_out;
end $$;

create or replace function chat_react(p_msg uuid, p_user uuid, p_emoji text) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if exists (select 1 from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji) then
    delete from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji;
  elsif (select count(distinct emoji) from chat_reactions where message_id = p_msg and emoji <> p_emoji) < 20 then
    insert into chat_reactions (message_id, user_id, emoji) values (p_msg, p_user, left(p_emoji, 16)) on conflict do nothing;
  end if;
  return chat_msg_json(v);
end $$;

create or replace function chat_pin(p_msg uuid, p_user uuid, p_on boolean) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_on and v.pinned_at is null and (select count(*) from chat_messages where chat_id = v.chat_id and pinned_at is not null) >= 50 then
    raise exception 'Up to 50 pinned messages per chat' using errcode = 'P0013';
  end if;
  update chat_messages set pinned_at = case when p_on then coalesce(pinned_at, now()) end, pinned_by = case when p_on then coalesce(pinned_by, p_user) end
  where id = v.id returning * into v;
  return chat_msg_json(v);
end $$;

create or replace function chat_trim(p_days int, p_batch int) returns jsonb language plpgsql as $$
declare v_files text[]; v_count int; v_ids uuid[]; v_cut timestamptz := now() - make_interval(days => p_days);
begin
  -- One pick, used for the files and the delete alike. A message is old when it AND every reply to it are.
  select coalesce(array_agg(id), '{}') into v_ids from (
    select m.id from chat_messages m
    where m.created_at < v_cut
      and not exists (select 1 from chat_messages r where r.parent_id = m.id and r.created_at >= v_cut)
    order by m.created_at, m.id limit p_batch
  ) s;
  with gone_files as (
    select unnest(array[a.drive_file_id, a.preview_file_id]) as drive_file_id from chat_attachments a
    where (a.message_id = any(v_ids)
       or a.message_id in (select r.id from chat_messages r where r.parent_id = any(v_ids))
       or (a.message_id is null and a.created_at < now() - interval '1 day'))
  ) select coalesce(array_agg(drive_file_id) filter (where drive_file_id is not null), '{}') into v_files from gone_files;
  delete from chat_attachments where message_id is null and created_at < now() - interval '1 day';
  with del as (delete from chat_messages where id = any(v_ids) returning 1) select count(*) into v_count from del;
  delete from chat_viewing where until < now() - interval '1 hour';
  return jsonb_build_object('deleted', v_count, 'files', to_jsonb(v_files));
end $$;

create index if not exists chat_messages_reply_to_idx on chat_messages (reply_to) where reply_to is not null;

-- One row per stored file: drop message-less duplicates of a file another row already holds, then the index.
delete from chat_attachments a
where a.message_id is null
  and exists (select 1 from chat_attachments b where b.drive_file_id = a.drive_file_id and b.id <> a.id
              and (b.message_id is not null or b.created_at < a.created_at or (b.created_at = a.created_at and b.id < a.id)));
-- Only when no duplicates are left (two rows of one file that both belong to messages are kept as they
-- are, and the index waits) — so this never stops the rest of the file from applying.
do $$ begin
  if not exists (select 1 from chat_attachments where drive_file_id is not null group by drive_file_id having count(*) > 1) then
    create unique index if not exists chat_attachments_drive_file_uq on chat_attachments (drive_file_id);
  else
    raise notice 'chat_attachments: duplicate files remain, unique index not created';
  end if;
end $$;
