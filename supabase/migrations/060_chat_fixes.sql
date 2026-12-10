-- 060: Two small fixes. Re-runnable.
--
-- 1. A series' chat group (055 "Discuss in chat") drops a person when they are taken off the series, the
--    way app groups follow app_members. Admins stay (they see every meeting anyway). Leaving goes through
--    chat_remove_member, so the last owner hands the group on and "X left" is shown. Deleting the whole
--    series leaves its group alone (its messages are kept; chats.series_id is cleared by the foreign key).
--
-- 2. notifications.url: where an Inbox row leads when it has no task (the "My day" summary points at
--    meetings, approvals or my tasks; the push already used it). Null = the Inbox's own default.

create or replace function chat_series_member_left() returns trigger language plpgsql as $$
declare v_chat uuid;
begin
  -- The series itself is going (cascade): keep its group as it is.
  if not exists (select 1 from meeting_series where id = old.series_id) then return old; end if;
  if exists (select 1 from users where id = old.user_id and role = 'admin') then return old; end if;
  select id into v_chat from chats where series_id = old.series_id and kind = 'group';
  if v_chat is not null then perform chat_remove_member(v_chat, old.user_id, old.user_id); end if;
  return old;
end $$;

drop trigger if exists meeting_series_members_chat_sync on meeting_series_members;
create trigger meeting_series_members_chat_sync after delete on meeting_series_members
  for each row execute function chat_series_member_left();

revoke all on function chat_series_member_left() from public, anon, authenticated;
grant execute on function chat_series_member_left() to service_role;

alter table notifications add column if not exists url text;
