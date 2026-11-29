CREATE TABLE public.mechanic_feedback (
  id uuid PRIMARY KEY,
  feedback jsonb NOT NULL CHECK (jsonb_typeof(feedback) = 'object'),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.mechanic_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mechanic_feedback FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.mechanic_feedback TO service_role;
