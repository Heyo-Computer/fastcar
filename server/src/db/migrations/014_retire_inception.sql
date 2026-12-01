-- InceptionLabs (Mercury) is retired. The conductor now runs on OpenRouter or
-- OMLX, chosen at runtime in Settings → Models.
--
-- A builtin row with NULL model columns already follows the setting. Any
-- builtin that pinned inceptionlabs goes back to NULL so it follows it too.
-- User-created agents must keep a complete model (agents_user_complete), so
-- they move to the new default conductor model on OpenRouter; re-pick it in
-- the agent builder if that is not what you want.
UPDATE agents
   SET model_provider = NULL, model_slug = NULL, updated_at = now()
 WHERE model_provider = 'inceptionlabs' AND is_builtin;

UPDATE agents
   SET model_provider = 'openrouter', model_slug = 'google/gemini-3.8-flash', updated_at = now()
 WHERE model_provider = 'inceptionlabs' AND NOT is_builtin;

ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_model_provider_check;
ALTER TABLE agents
  ADD CONSTRAINT agents_model_provider_check CHECK (model_provider IN ('openrouter','omlx'));
