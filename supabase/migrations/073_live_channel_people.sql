-- 073: live chat channels only for active people of the panel. Safe to run twice; works with the code before and after it.
-- (073) Only people of THIS panel: a token names someone in users who is active. The project's own sign-up
-- (Supabase Auth) also issues "authenticated" tokens, and those people are nobody here.
create or replace function ft_live_person() returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
  return exists (select 1 from public.users u where u.id::text = (auth.jwt() ->> 'sub') and u.is_active);
end $$;
revoke all on function ft_live_person() from public, anon;
grant execute on function ft_live_person() to authenticated, service_role;

do $$ begin
  if exists (select 1 from information_schema.tables where table_schema = 'realtime' and table_name = 'messages') then
    execute 'drop policy if exists ft_chat_read on realtime.messages';
    execute $p$create policy ft_chat_read on realtime.messages for select to authenticated
      using ((realtime.topic() = 'user:' || (auth.jwt() ->> 'sub') or realtime.topic() = 'presence:team') and public.ft_live_person())$p$;
    execute 'drop policy if exists ft_chat_presence on realtime.messages';
    execute $p$create policy ft_chat_presence on realtime.messages for insert to authenticated
      with check (realtime.topic() = 'presence:team' and extension = 'presence' and public.ft_live_person())$p$;
  end if;
end $$;

-- A deactivated person's channel gets no new messages, even in the minutes before their pass runs out.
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
      for r in select m.user_id from chat_members m join users u on u.id = m.user_id and u.is_active where m.chat_id = p_chat loop
        execute 'select realtime.send($1, $2, $3, true)' using v_event, 'chat', 'user:' || r.user_id::text;
      end loop;
      v_live := true;
    exception when others then
      v_live := false;
    end;
  end if;
  return v_res || jsonb_build_object('live', v_live);
end $$;
revoke all on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) from public, anon, authenticated;
grant execute on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) to service_role;
