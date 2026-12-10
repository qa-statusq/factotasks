-- 058: store "What's new" notes per release, and the weekly per-app digest guard.
--
-- releases.store_notes: short, store-ready bullet notes written from the version's done tasks
-- (Gemini, or a plain list of task titles as a fallback). Generated once, then editable; included
-- under the "is live" announcement in the app's group chat. Separate from `description` (the
-- team's own "Release notes" field) and `notes` (internal notes).
--
-- app_digest_claim(week): the Friday digest posts in every app group once per ISO week. The claim
-- is one atomic upsert on app_settings ('app_digest_week' = '2026-W50'); two overlapping cron
-- runs cannot both win. Re-runnable.

alter table releases add column if not exists store_notes    text;
alter table releases add column if not exists store_notes_at timestamptz;
alter table releases add column if not exists store_notes_by uuid references users(id) on delete set null;

create or replace function app_digest_claim(p_week text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into app_settings (key, value) values ('app_digest_week', to_jsonb(p_week))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where app_settings.value is distinct from excluded.value;
  return found;
end;
$$;

revoke all on function app_digest_claim(text) from public, anon, authenticated;
grant execute on function app_digest_claim(text) to service_role;

-- A line from the panel (like chat_system) that also records the T-numbers it names, so the chat
-- can show their task cards (chat_messages.task_numbers). Used by the weekly digest.
create or replace function chat_system_tasks(p_chat uuid, p_body text, p_tasks int[]) returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body, task_numbers)
  values (p_chat, v_seq, 'system', left(p_body, 4000), coalesce((select array_agg(distinct x) from unnest(p_tasks[1:20]) x where x > 0), '{}'));
end $$;

revoke all on function chat_system_tasks(uuid, text, int[]) from public, anon, authenticated;
grant execute on function chat_system_tasks(uuid, text, int[]) to service_role;
