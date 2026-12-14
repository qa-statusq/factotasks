-- 066: Panel posts count as unread. Re-runnable.
--
-- A post from the panel in an app group (weekly digest, "is live") already reaches people's devices,
-- but the group never showed it as unread (only text messages were counted). Now it does, like a
-- message from a person. Membership lines ("X added Y", renames) stay quiet.

alter table chat_messages add column if not exists post boolean not null default false;

-- A post from the panel: a system line that counts as unread, with the T-numbers it names (task cards).
create or replace function chat_post(p_chat uuid, p_body text, p_tasks int[] default '{}') returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body, task_numbers, post)
  values (p_chat, v_seq, 'system', left(p_body, 4000), coalesce((select array_agg(distinct x) from unnest((coalesce(p_tasks, '{}'))[1:20]) x where x > 0), '{}'), true);
end $$;

revoke all on function chat_post(uuid, text, int[]) from public, anon, authenticated;
grant execute on function chat_post(uuid, text, int[]) to service_role;

create or replace function chat_list(p_user uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.pinned_at desc nulls last, x.sort_at desc), '[]'::jsonb) from (
    select c.id, c.kind, c.app_id,
      case when c.kind = 'app' then a.name else c.title end as title,
      coalesce(a.color, c.color) as color, a.icon_url,
      c.last_seq, c.last_message_at, coalesce(c.last_message_at, c.created_at) as sort_at, c.archived_at,
      m.role, m.last_read_seq, m.notify, m.muted_until, m.pinned_at,
      (select count(*) from (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and (u.parent_id is null or u.also_in_chat)
        and (u.kind = 'text' or u.post) and u.sender_id is distinct from p_user and u.deleted_at is null limit 99) z) as unread,
      exists (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and p_user = any(u.mentions) and u.deleted_at is null) as mentioned,
      (select count(*) from chat_members cm where cm.chat_id = c.id) as member_count,
      case when c.kind = 'dm' then (
        select jsonb_build_object('id', uu.id, 'first_name', uu.first_name, 'last_name', uu.last_name, 'color', uu.color, 'is_active', uu.is_active, 'title', uu.title, 'last_seen_at', uu.last_seen_at)
        from chat_members o join users uu on uu.id = o.user_id
        where o.chat_id = c.id order by (o.user_id = p_user), o.joined_at limit 1) end as other,
      (select jsonb_build_object('body', left(lm.body, 160), 'sender_id', lm.sender_id, 'kind', lm.kind, 'deleted', lm.deleted_at is not null,
          'files', (select count(*) from chat_attachments fa where fa.message_id = lm.id), 'created_at', lm.created_at)
        from chat_messages lm where lm.chat_id = c.id and (lm.parent_id is null or lm.also_in_chat) order by lm.seq desc limit 1) as last_message
    from chat_members m
    join chats c on c.id = m.chat_id
    left join apps a on a.id = c.app_id
    where m.user_id = p_user and m.hidden_at is null
  ) x
$$;
