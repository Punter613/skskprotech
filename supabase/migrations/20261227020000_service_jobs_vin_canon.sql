-- Canonical VIN for hold binding (S-01 / T-01 / S2-01, Brian, Dec 27 2026).
-- findVinHolds compared the cleaned VIN against vehicle_vin as typed, so a
-- held job saved with a dash or space never matched and the DO NOT DRIVE
-- hold did not carry to the vehicle's next job. This stored generated column
-- holds the canonical VIN for every row, legacy rows included, the moment the
-- migration runs; no payload rewrite. It mirrors canonicalVin() in
-- src/services/vin.canonical.js using immutable functions only:
--   upper; drop every character outside A-Z and 0-9 (covers whitespace, NBSP,
--   zero-width characters, - . / and any other punctuation); I->1, O->0, Q->0;
--   null unless exactly 17 characters of [A-HJ-NPR-Z0-9] remain.
-- Known gap: Postgres has no immutable NFKC, so a legacy row typed with
-- full-width characters stays null here. Node stores the canonical VIN from
-- this release on, so the gap is limited to legacy rows. Where Node rejects a
-- string that SQL would accept (any punctuation Node does not strip), SQL
-- only over-matches, the safe direction for a hold.
-- Deploy order: apply before the API release. Without the column the hold
-- lookup errors and every status reads DO NOT DRIVE (fails closed).
-- Repository file only: applying it to any Supabase project needs the
-- owner's explicit go.
alter table public.service_jobs
  add column if not exists vehicle_vin_canon text
  generated always as (
    case
      when translate(regexp_replace(upper(coalesce(vehicle_vin, '')), '[^A-Z0-9]', '', 'g'), 'IOQ', '100')
        ~ '^[A-HJ-NPR-Z0-9]{17}$'
      then translate(regexp_replace(upper(coalesce(vehicle_vin, '')), '[^A-Z0-9]', '', 'g'), 'IOQ', '100')
    end
  ) stored;

comment on column public.service_jobs.vehicle_vin_canon is
  'Canonical VIN (generated from vehicle_vin; mirrors canonicalVin()). Null unless 17 valid characters. Used for shop-scoped DO NOT DRIVE hold binding.';

-- VIN-bound hold lookup: the API reads one shop''s jobs for one canonical VIN.
create index if not exists service_jobs_shop_payload_vin_canon_idx
  on public.service_jobs ((payload->>'shopId'), vehicle_vin_canon);
