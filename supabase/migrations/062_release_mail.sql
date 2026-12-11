-- 062: release emails. When a version is marked released, everyone on its app's release list gets one email
-- (lib/release-mail.ts), sent from the Workspace mailbox RELEASE_MAIL_FROM through the Gmail API.
-- Re-runnable.

-- Per app: who gets the email (plain addresses) and whether it is sent at all.
alter table apps add column if not exists release_mail_to text[] not null default '{}';
alter table apps add column if not exists release_mail_on boolean not null default true;

-- Per version: sent once. mail_claim stops two instances sending the same email; tries/error for the retry in the cron.
alter table releases add column if not exists mail_sent_at timestamptz;
alter table releases add column if not exists mail_sent_to int;
alter table releases add column if not exists mail_tries smallint not null default 0;
alter table releases add column if not exists mail_error text;
alter table releases add column if not exists mail_claim timestamptz;

-- The cron's retry looks only at released versions whose email hasn't gone yet.
create index if not exists releases_mail_pending_idx on releases (marked_released_at) where status = 'released' and mail_sent_at is null;
