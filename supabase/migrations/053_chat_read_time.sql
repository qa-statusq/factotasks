-- 053: read receipts with a time. chat_members.last_read_at = when the person last read further in the
-- chat, so "Seen 5 min ago" (one-to-one) and "Seen by … · when" (groups) can be shown. Re-runnable.
alter table chat_members add column if not exists last_read_at timestamptz;

-- Read up to here (only ever forward, never past the newest message); the time moves only when the mark does.
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language sql as $$
  update chat_members
     set last_read_at = case when least(p_seq, (select last_seq from chats where id = p_chat)) > last_read_seq then now() else last_read_at end,
         last_read_seq = greatest(last_read_seq, least(p_seq, (select last_seq from chats where id = p_chat)))
   where chat_id = p_chat and user_id = p_user
  returning last_read_seq
$$;
revoke all on function chat_mark_read(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function chat_mark_read(uuid, uuid, bigint) to service_role;
