-- Writing-style examples may be in any supported language, not only English and Norwegian.
-- The one list of languages lives in the engine code (@lares/compose-contract); the database
-- checks only the shape of the code, as brief_settings already does. Norwegian was stored as
-- 'no' before the list existed; the list calls it 'nb', so existing rows are renamed.
ALTER TABLE voice_exemplar DROP CONSTRAINT IF EXISTS voice_exemplar_lang_check;
UPDATE voice_exemplar SET lang = 'nb' WHERE lang = 'no';
ALTER TABLE voice_exemplar ADD CONSTRAINT voice_exemplar_lang_check CHECK (lang ~ '^[a-z]{2}$');
