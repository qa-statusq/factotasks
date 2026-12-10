-- 055: "Discuss in chat" on a meeting of a SERIES opens ONE group for the whole series (not a new group
-- per date). chats.series_id ties the group to its series (at most one). The first call adopts the newest
-- date-wise group (052) of that series, renamed to the series, so its messages are kept; with none it
-- makes the group (the series' people, the caller as owner). Later calls add the caller if missing.
-- One-time meetings (no series) keep their own group via chat_meeting_group. Re-runnable.

alter table chats add column if not exists series_id uuid references meeting_series(id) on delete set null;
create unique index if not exists chats_series_uidx on chats (series_id) where series_id is not null;

create or replace function chat_series_group(p_series uuid, p_by uuid, p_title text, p_members uuid[], p_color text)
returns jsonb language plpgsql as $$
declare v uuid; v_new boolean := false;
begin
  perform pg_advisory_xact_lock(hashtext('chat-series:' || p_series::text));
  select id into v from chats where series_id = p_series;
  if v is null then
    select c.id into v from chats c join meetings m on m.id = c.meeting_id
    where m.series_id = p_series and c.kind = 'group' order by c.created_at desc limit 1;
    if v is not null then
      update chats set series_id = p_series, title = left(trim(p_title), 80) where id = v;
      perform chat_system(v, 'This is now the group for every ' || left(trim(p_title), 80) || ' meeting');
    else
      v := chat_create_group(p_by, p_title, p_members, p_color);
      update chats set series_id = p_series where id = v;
      v_new := true;
    end if;
  end if;
  if not v_new then
    insert into chat_members (chat_id, user_id)
    select v, u.id from users u where u.id = p_by and u.is_active and (select count(*) from chat_members where chat_id = v) < 200
    on conflict do nothing;
    if found then perform chat_system(v, chat_user_name(p_by) || ' joined'); end if;
  end if;
  return jsonb_build_object('id', v, 'created', v_new);
end $$;

revoke all on function chat_series_group(uuid, uuid, text, uuid[], text) from public, anon, authenticated;
grant execute on function chat_series_group(uuid, uuid, text, uuid[], text) to service_role;
