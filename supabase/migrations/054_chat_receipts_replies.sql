-- 054: WhatsApp-style receipts and replies. Re-runnable.
--  * chat_members.last_delivered_seq — how far each person's devices have RECEIVED the chat (a device
--    confirms what reaches it); reading implies delivered.
--  * chat_receipts — every forward move of a delivered / read mark, with its time, so "Message info" can say
--    exactly when each person got and read a message (the first mark at or past the message). Trimmed after
--    3 months like the messages themselves.
--  * chat_messages.reply_to — a reply that quotes another message of the chat (any sender, mine too).

alter table chat_members add column if not exists last_delivered_seq bigint not null default 0;
alter table chat_members add column if not exists last_read_at timestamptz;   -- (053), in case 053 was skipped
alter table chat_messages add column if not exists reply_to uuid references chat_messages(id) on delete set null;

create table if not exists chat_receipts (
  chat_id uuid not null references chats(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  kind    text not null check (kind in ('delivered','read')),
  seq     bigint not null,
  at      timestamptz not null default now(),
  primary key (chat_id, user_id, kind, seq)
);
create index if not exists chat_receipts_at_idx on chat_receipts (at);
alter table chat_receipts enable row level security;
revoke all on table chat_receipts from anon, authenticated;
grant all on table chat_receipts to service_role;

-- One message as the app reads it; a reply carries a short preview of the message it quotes.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'also_in_chat', m.also_in_chat, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'repliers', case when m.reply_count > 0 then coalesce((
      select jsonb_agg(s.sender_id order by s.last desc) from (
        select r.sender_id, max(r.seq) as last from chat_messages r
        where r.parent_id = m.id and r.sender_id is not null and r.deleted_at is null
        group by r.sender_id order by max(r.seq) desc limit 3) s), '[]'::jsonb) else '[]'::jsonb end,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'pinned_at', m.pinned_at, 'pinned_by', m.pinned_by,
    'reply_to', case when m.reply_to is null then null else (
      select jsonb_build_object('id', q.id, 'seq', q.seq, 'sender_id', q.sender_id,
        'body', case when q.deleted_at is null then left(q.body, 160) else '' end,
        'deleted', q.deleted_at is not null,
        'files', (select count(*) from chat_attachments a where a.message_id = q.id),
        'mime', (select a.mime from chat_attachments a where a.message_id = q.id order by a.created_at, a.id limit 1))
      from chat_messages q where q.id = m.reply_to) end,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb) end
  )
$$;

-- Send (adds p_reply: the message this one quotes). The older forms go first, so a call by name finds exactly one.
drop function if exists chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean);
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean);
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]);
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false, p_reply uuid default null)
returns jsonb language plpgsql as $$
declare v_seq bigint; v_msg chat_messages; v_reply uuid;
begin
  if p_client is not null then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    if found then return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true); end if;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and user_id = p_sender) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = p_chat and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text' and deleted_at is null) then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  -- A quote must be a message of this chat; anything else is simply dropped.
  if p_reply is not null then
    select id into v_reply from chat_messages where id = p_reply and chat_id = p_chat and kind = 'text';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, also_in_chat, mentions, task_numbers, client_id, reply_to)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, p_parent is not null and coalesce(p_also, false),
            coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client, v_reply)
    returning * into v_msg;
  exception when unique_violation then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true);
  end;
  if coalesce(array_length(p_files, 1), 0) > 0 then
    update chat_attachments set message_id = v_msg.id
    where id = any(p_files) and chat_id = p_chat and uploaded_by = p_sender and message_id is null;
  end if;
  if p_parent is not null then
    update chat_messages set reply_count = reply_count + 1, last_reply_at = now() where id = p_parent;
  end if;
  -- A reply only in its thread leaves the chat's read mark alone (the chat may still have unread messages).
  if p_parent is null or v_msg.also_in_chat then
    update chat_members set last_read_seq = greatest(last_read_seq, v_seq), last_delivered_seq = greatest(last_delivered_seq, v_seq)
    where chat_id = p_chat and user_id = p_sender;
  end if;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

create or replace function chat_send_live(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false, p_reply uuid default null)
returns jsonb language plpgsql as $$
declare v_res jsonb; v_event jsonb; v_live boolean := false; r record;
begin
  v_res := chat_send(p_chat, p_sender, p_body, p_parent, p_client, p_mentions, p_tasks, p_files, p_also, p_reply);
  if coalesce((v_res->>'duplicate')::boolean, false) then
    return v_res || jsonb_build_object('live', false);
  end if;
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    begin
      v_event := jsonb_build_object('type', 'message', 'chat_id', p_chat, 'seq', (v_res->'message'->>'seq')::bigint, 'message', v_res->'message');
      for r in select user_id from chat_members where chat_id = p_chat loop
        execute 'select realtime.send($1, $2, $3, true)' using v_event, 'chat', 'user:' || r.user_id::text;
      end loop;
      v_live := true;
    exception when others then
      v_live := false;
    end;
  end if;
  return v_res || jsonb_build_object('live', v_live);
end $$;

-- Read up to here (only forward, never past the newest message). Reading is also receiving; each move is kept with its time.
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language plpgsql as $$
declare v_old bigint; v_old_d bigint; v_new bigint;
begin
  select m.last_read_seq, m.last_delivered_seq, least(p_seq, c.last_seq) into v_old, v_old_d, v_new
  from chat_members m join chats c on c.id = m.chat_id where m.chat_id = p_chat and m.user_id = p_user;
  if not found then return null; end if;
  if v_new > v_old then
    update chat_members set last_read_seq = v_new, last_read_at = now(), last_delivered_seq = greatest(last_delivered_seq, v_new)
    where chat_id = p_chat and user_id = p_user;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'read', v_new) on conflict do nothing;
    if v_new > v_old_d then
      insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'delivered', v_new) on conflict do nothing;
    end if;
    return v_new;
  end if;
  return v_old;
end $$;

-- A person's devices received these chats up to these numbers. Only forward, only chats they are in.
-- Returns the moves made, with the people whose messages just reached them (they get the double tick).
create or replace function chat_mark_delivered(p_user uuid, p_chats uuid[], p_seqs bigint[]) returns jsonb language plpgsql as $$
declare v_out jsonb := '[]'::jsonb; r record; v_senders uuid[];
begin
  for r in
    select m.chat_id, m.last_delivered_seq as old, least(x.seq, c.last_seq) as new
    from unnest(p_chats, p_seqs) as x(chat_id, seq)
    join chat_members m on m.chat_id = x.chat_id and m.user_id = p_user
    join chats c on c.id = m.chat_id
    where least(x.seq, c.last_seq) > m.last_delivered_seq
  loop
    update chat_members set last_delivered_seq = r.new where chat_id = r.chat_id and user_id = p_user and last_delivered_seq < r.new;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (r.chat_id, p_user, 'delivered', r.new) on conflict do nothing;
    select coalesce(array_agg(distinct sender_id), '{}') into v_senders from chat_messages
    where chat_id = r.chat_id and seq > r.old and seq <= r.new and sender_id is not null and sender_id <> p_user;
    v_out := v_out || jsonb_build_object('chat_id', r.chat_id, 'seq', r.new, 'senders', to_jsonb(v_senders));
  end loop;
  return v_out;
end $$;

-- "Message info": for each other member, whether and when the message reached them and was read
-- (the first mark at or past it). Marks older than 054 have no time: delivered / read without "at".
create or replace function chat_message_receipts(p_msg uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', mb.user_id,
    'delivered', mb.last_delivered_seq >= msg.seq or mb.last_read_seq >= msg.seq,
    'read', mb.last_read_seq >= msg.seq,
    'delivered_at', (select min(r.at) from chat_receipts r where r.chat_id = msg.chat_id and r.user_id = mb.user_id and r.seq >= msg.seq),
    'read_at', (select min(r.at) from chat_receipts r where r.chat_id = msg.chat_id and r.user_id = mb.user_id and r.kind = 'read' and r.seq >= msg.seq)
  ) order by mb.joined_at), '[]'::jsonb)
  from chat_messages msg join chat_members mb on mb.chat_id = msg.chat_id and mb.user_id is distinct from msg.sender_id
  where msg.id = p_msg
$$;

revoke all on function chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) from public, anon, authenticated;
revoke all on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) from public, anon, authenticated;
revoke all on function chat_mark_read(uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function chat_mark_delivered(uuid, uuid[], bigint[]) from public, anon, authenticated;
revoke all on function chat_message_receipts(uuid) from public, anon, authenticated;
grant execute on function chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) to service_role;
grant execute on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) to service_role;
grant execute on function chat_mark_read(uuid, uuid, bigint) to service_role;
grant execute on function chat_mark_delivered(uuid, uuid[], bigint[]) to service_role;
grant execute on function chat_message_receipts(uuid) to service_role;
