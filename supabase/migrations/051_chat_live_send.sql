-- 051: chat sends delivered by the database itself.
-- chat_send_live = chat_send, then the new message is broadcast from inside the database (Supabase
-- Realtime "broadcast from database", realtime.send) to every member's private channel user:<id> —
-- the same event the server used to send over REST, one network trip earlier. If realtime.send is
-- missing or fails, the send still succeeds and returns live = false: the server broadcasts instead.
-- Re-runnable.

create or replace function chat_send_live(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false)
returns jsonb language plpgsql as $$
declare v_res jsonb; v_event jsonb; v_live boolean := false; r record;
begin
  v_res := chat_send(p_chat, p_sender, p_body, p_parent, p_client, p_mentions, p_tasks, p_files, p_also);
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

revoke all on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean) from public, anon, authenticated;
grant execute on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean) to service_role;
