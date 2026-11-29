-- Bunnji can't pass the caller's number through on forwarded calls, so every
-- forwarded call arrives as the office line (03 8762 6779). Sally asks for the
-- caller's name and best number early in the call and stores them here; the
-- forwarding numbers are listed so they're never treated as a caller's own.
alter table public.receptionist_calls
  add column if not exists contact_name   text,
  add column if not exists contact_number text;
comment on column public.receptionist_calls.contact_number is 'Number the caller gave Sally (forwarded calls arrive with the office number as caller ID). Used for the quote link, callbacks and the feedback text.';

insert into public.settings (key, value, company_id, updated_at)
select 'receptionist-forwarding-numbers', '0387626779,1300652866',
       '00000000-0000-0000-0000-000000000001', now()
 where not exists (select 1 from public.settings where key = 'receptionist-forwarding-numbers'
                     and company_id = '00000000-0000-0000-0000-000000000001');
