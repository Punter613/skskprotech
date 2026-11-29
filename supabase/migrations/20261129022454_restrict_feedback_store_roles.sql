REVOKE ALL ON TABLE public.feedback_examples, public.quick_feedback FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.feedback_examples, public.quick_feedback TO service_role;
