-- 048: the MOM format of a meeting series.
--   timeline: tasks under "Tasks for Completion by <date>", "Tasks in Progress", "Tasks set on Hold"… (the default)
--   points:   no dates — each point as "Topic: what was decided / what will be done", app by app
-- One-time meetings use the timeline format. Re-runnable.

alter table meeting_series add column if not exists mom_template text not null default 'timeline';
do $$ begin
  alter table meeting_series add constraint meeting_series_mom_template_chk check (mom_template in ('timeline','points'));
exception when duplicate_object then null; end $$;
