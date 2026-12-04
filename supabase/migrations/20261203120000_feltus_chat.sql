-- FELTUS Chat persistence (standalone /chat module, Phase A).
-- A thread belongs to exactly one user. app_id is optional: NULL is a standalone
-- conversation, otherwise the thread is linked to an application the owner can read.
-- Every policy is owner-only (owner_id = auth.uid()); there is no anonymous, shared,
-- or permissive fallback access.

CREATE TABLE IF NOT EXISTS public.feltus_chat_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id UUID NOT NULL,
    app_id UUID NULL REFERENCES public.feltus_applications(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New chat'
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    model TEXT NULL CHECK (model IS NULL OR char_length(model) <= 200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS feltus_chat_threads_owner_updated_idx
    ON public.feltus_chat_threads (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS feltus_chat_threads_owner_app_updated_idx
    ON public.feltus_chat_threads (owner_id, app_id, updated_at DESC)
    WHERE app_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.feltus_chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID NOT NULL REFERENCES public.feltus_chat_threads(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 100000),
    status TEXT NOT NULL DEFAULT 'complete'
        CHECK (status IN ('complete', 'interrupted', 'failed')),
    model TEXT NULL CHECK (model IS NULL OR char_length(model) <= 200),
    usage JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS feltus_chat_messages_thread_created_idx
    ON public.feltus_chat_messages (thread_id, created_at);
CREATE INDEX IF NOT EXISTS feltus_chat_messages_owner_idx
    ON public.feltus_chat_messages (owner_id);

ALTER TABLE public.feltus_chat_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feltus_chat_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS feltus_chat_threads_owner_select ON public.feltus_chat_threads;
DROP POLICY IF EXISTS feltus_chat_threads_owner_insert ON public.feltus_chat_threads;
DROP POLICY IF EXISTS feltus_chat_threads_owner_update ON public.feltus_chat_threads;
DROP POLICY IF EXISTS feltus_chat_threads_owner_delete ON public.feltus_chat_threads;

CREATE POLICY feltus_chat_threads_owner_select ON public.feltus_chat_threads
FOR SELECT TO authenticated
USING (owner_id = auth.uid());

-- A linked app_id must be an application the owner can read; a standalone thread has none.
CREATE POLICY feltus_chat_threads_owner_insert ON public.feltus_chat_threads
FOR INSERT TO authenticated
WITH CHECK (
    owner_id = auth.uid()
    AND (app_id IS NULL OR public.feltus_can_access_app(app_id, 'read'))
);

CREATE POLICY feltus_chat_threads_owner_update ON public.feltus_chat_threads
FOR UPDATE TO authenticated
USING (owner_id = auth.uid())
WITH CHECK (owner_id = auth.uid());

CREATE POLICY feltus_chat_threads_owner_delete ON public.feltus_chat_threads
FOR DELETE TO authenticated
USING (owner_id = auth.uid());

DROP POLICY IF EXISTS feltus_chat_messages_owner_select ON public.feltus_chat_messages;
DROP POLICY IF EXISTS feltus_chat_messages_owner_insert ON public.feltus_chat_messages;
DROP POLICY IF EXISTS feltus_chat_messages_owner_delete ON public.feltus_chat_messages;

CREATE POLICY feltus_chat_messages_owner_select ON public.feltus_chat_messages
FOR SELECT TO authenticated
USING (owner_id = auth.uid());

-- Messages may only be added to the caller's own threads.
CREATE POLICY feltus_chat_messages_owner_insert ON public.feltus_chat_messages
FOR INSERT TO authenticated
WITH CHECK (
    owner_id = auth.uid()
    AND EXISTS (
        SELECT 1
          FROM public.feltus_chat_threads thread
         WHERE thread.id = thread_id
           AND thread.owner_id = auth.uid()
    )
);

CREATE POLICY feltus_chat_messages_owner_delete ON public.feltus_chat_messages
FOR DELETE TO authenticated
USING (owner_id = auth.uid());

-- Explicit grants. Messages are append-only for users (no UPDATE). On threads, users may
-- only change the title, model, and updated_at; owner_id and app_id are fixed at creation.
REVOKE ALL ON public.feltus_chat_threads, public.feltus_chat_messages FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.feltus_chat_threads TO authenticated;
GRANT UPDATE (title, model, updated_at) ON public.feltus_chat_threads TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.feltus_chat_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.feltus_chat_threads, public.feltus_chat_messages TO service_role;
