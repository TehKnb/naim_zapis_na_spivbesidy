-- Підтримка актуальної дати для лідів у «Передзвонити»: коли і яку дату в картці система замінила.
-- Якщо «так» приходить одразу після заміни, невідомо, який час назвав агент, — рішення за менеджером.
ALTER TABLE interview_offers
  ADD COLUMN replaced_start timestamptz,
  ADD COLUMN replaced_at    timestamptz;
