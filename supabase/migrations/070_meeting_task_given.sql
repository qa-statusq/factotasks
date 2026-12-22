-- 070: a task that already existed and was given again in a meeting ("Use this task" instead of a duplicate).
-- `given` = it counts as given in that meeting (its task check, its MOM). A plain pin stays an agenda item.
-- Safe to run more than once.
alter table meeting_tasks add column if not exists given boolean not null default false;
notify pgrst, 'reload schema';
