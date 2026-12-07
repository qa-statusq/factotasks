-- 052: "Discuss in chat" on a meeting — one group per meeting, made the first time someone asks.
-- chats.meeting_id ties the group to its meeting (at most one); chat_meeting_group makes it (the meeting's
-- people, the caller as owner) or, when it is already there, adds the caller (back) if they aren't in it.
-- A lock per meeting keeps two people clicking at once from making two groups. Re-runnable.

alter table chats add column if not exists meeting_id uuid references meetings(id) on delete set null;
create unique index if not exists chats_meeting_uidx on chats (meeting_id) where meeting_id is not null;

create or replace function chat_meeting_group(p_meeting uuid, p_by uuid, p_title text, p_members uuid[], p_color text)
returns jsonb language plpgsql as $$
declare v uuid; v_new boolean := false;
begin
  perform pg_advisory_xact_lock(hashtext('chat-meeting:' || p_meeting::text));
  select id into v from chats where meeting_id = p_meeting;
  if v is null then
    v := chat_create_group(p_by, p_title, p_members, p_color);
    update chats set meeting_id = p_meeting where id = v;
    v_new := true;
  else
    insert into chat_members (chat_id, user_id)
    select v, u.id from users u where u.id = p_by and u.is_active and (select count(*) from chat_members where chat_id = v) < 200
    on conflict do nothing;
    if found then perform chat_system(v, chat_user_name(p_by) || ' joined'); end if;
  end if;
  return jsonb_build_object('id', v, 'created', v_new);
end $$;

revoke all on function chat_meeting_group(uuid, uuid, text, uuid[], text) from public, anon, authenticated;
grant execute on function chat_meeting_group(uuid, uuid, text, uuid[], text) to service_role;
