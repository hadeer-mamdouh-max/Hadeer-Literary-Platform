CREATE TABLE "audit_ledger" (
	"sequence_number" bigserial PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_user_id" uuid,
	"actor_type" varchar(30) NOT NULL,
	"action" varchar(100) NOT NULL,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" varchar(128) NOT NULL,
	"payload_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_address" "inet",
	"user_agent" text,
	"previous_hash" char(64) NOT NULL,
	"current_hash" char(64) NOT NULL,
	CONSTRAINT "chk_audit_ledger_actor_type" CHECK (actor_type IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER', 'SYSTEM_INTERNAL', 'PAYMENT_WEBHOOK')),
	CONSTRAINT "chk_audit_ledger_actor_integrity" CHECK (actor_type NOT IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER') OR actor_user_id IS NOT NULL),
	CONSTRAINT "chk_audit_ledger_previous_hash_hex" CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chk_audit_ledger_current_hash_hex" CHECK (current_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "audit_ledger" ADD CONSTRAINT "audit_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_audit_ledger_entity" ON "audit_ledger" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "idx_audit_ledger_actor" ON "audit_ledger" USING btree ("actor_user_id","occurred_at");
--> statement-breakpoint
CREATE FUNCTION public.audit_build_preimage(
    p_previous_hash text,
    p_actor_user_id uuid,
    p_actor_type text,
    p_action text,
    p_entity_type text,
    p_entity_id text,
    p_payload_snapshot jsonb,
    p_ip_address inet,
    p_user_agent text,
    p_occurred_at timestamptz
)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
    v_fields text[];
    v_val text;
    v_bytes bytea;
    v_len bigint;
    v_out bytea := ''::bytea;
BEGIN
    IF p_previous_hash IS NULL OR p_actor_type IS NULL OR p_action IS NULL
       OR p_entity_type IS NULL OR p_entity_id IS NULL OR p_payload_snapshot IS NULL
       OR p_occurred_at IS NULL THEN
        RAISE EXCEPTION 'audit_build_preimage requires non-NULL mandatory audit fields'
            USING ERRCODE = '22004';
    END IF;

    -- Exact D-03 10-field order (sequence_number intentionally excluded):
    -- 1. previous_hash, 2. actor_user_id, 3. actor_type, 4. action, 5. entity_type,
    -- 6. entity_id, 7. payload_snapshot, 8. ip_address, 9. user_agent, 10. occurred_at
    v_fields := ARRAY[
        p_previous_hash,
        p_actor_user_id::text,
        p_actor_type,
        p_action,
        p_entity_type,
        p_entity_id,
        p_payload_snapshot::text,
        p_ip_address::text,
        p_user_agent,
        pg_catalog.to_char(
            p_occurred_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        )
    ];

    FOREACH v_val IN ARRAY v_fields LOOP
        IF v_val IS NULL THEN
            -- 0x00 (NULL marker) || 0x00000000 (uint32be zero length)
            v_out := v_out || '\x0000000000'::bytea;
        ELSE
            v_bytes := pg_catalog.convert_to(v_val, 'UTF8');
            v_len := pg_catalog.octet_length(v_bytes);
            IF v_len < 0 OR v_len > 4294967295 THEN
                RAISE EXCEPTION 'Audit field UTF-8 byte length out of uint32 range: %', v_len
                    USING ERRCODE = '22023';
            END IF;
            -- 0x01 (non-NULL marker) || uint32be UTF-8 byte length || UTF-8 bytes
            v_out := v_out
                || '\x01'::bytea
                || pg_catalog.decode(pg_catalog.lpad(pg_catalog.to_hex(v_len), 8, '0'), 'hex')
                || v_bytes;
        END IF;
    END LOOP;

    RETURN v_out;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.audit_append(
    p_actor_user_id uuid,
    p_actor_type varchar(30),
    p_action varchar(100),
    p_entity_type varchar(50),
    p_entity_id varchar(128),
    p_payload_snapshot jsonb DEFAULT '{}'::jsonb,
    p_ip_address inet DEFAULT NULL,
    p_user_agent text DEFAULT NULL
)
RETURNS public.audit_ledger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_occurred_at timestamptz;
    v_payload_snapshot jsonb;
    v_previous_hash text;
    v_preimage bytea;
    v_current_hash text;
    v_inserted public.audit_ledger;
BEGIN
    -- Mandatory AIR-05 / D-03 isolation guard: prevent stale snapshot chain forks under REPEATABLE READ
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'audit_append requires READ COMMITTED'
            USING ERRCODE = '55000';
    END IF;

    -- Approved audit_ledger advisory lock key:
    -- First 8 bytes of SHA-256('audit_ledger') = 0x448cbc423041b264 = 4939529883782066788 (big-endian int64)
    PERFORM pg_catalog.pg_advisory_xact_lock(4939529883782066788::bigint);

    -- Capture wall-clock timestamp once after lock acquisition; reused for both hash and INSERT
    v_occurred_at := pg_catalog.clock_timestamp();
    v_payload_snapshot := COALESCE(p_payload_snapshot, '{}'::jsonb);

    SELECT al.current_hash::text
      INTO v_previous_hash
      FROM public.audit_ledger AS al
     ORDER BY al.sequence_number DESC
     LIMIT 1;

    IF v_previous_hash IS NULL THEN
        v_previous_hash := pg_catalog.repeat('0', 64);
    END IF;

    v_preimage := public.audit_build_preimage(
        v_previous_hash,
        p_actor_user_id,
        p_actor_type::text,
        p_action::text,
        p_entity_type::text,
        p_entity_id::text,
        v_payload_snapshot,
        p_ip_address,
        p_user_agent,
        v_occurred_at
    );

    v_current_hash := pg_catalog.encode(pg_catalog.sha256(v_preimage), 'hex');

    INSERT INTO public.audit_ledger (
        occurred_at,
        actor_user_id,
        actor_type,
        action,
        entity_type,
        entity_id,
        payload_snapshot,
        ip_address,
        user_agent,
        previous_hash,
        current_hash
    ) VALUES (
        v_occurred_at,
        p_actor_user_id,
        p_actor_type,
        p_action,
        p_entity_type,
        p_entity_id,
        v_payload_snapshot,
        p_ip_address,
        p_user_agent,
        v_previous_hash,
        v_current_hash
    )
    RETURNING * INTO v_inserted;

    RETURN v_inserted;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.audit_verify_chain()
RETURNS TABLE (
    is_valid boolean,
    checked_count bigint,
    first_sequence bigint,
    last_sequence bigint,
    head_hash char(64),
    broken_sequence bigint,
    failure_reason text
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
    v_rec record;
    v_expected_prev text := pg_catalog.repeat('0', 64);
    v_recomputed text;
    v_count bigint := 0;
    v_first_seq bigint := NULL;
    v_last_seq bigint := NULL;
    v_head_hash char(64) := NULL;
BEGIN
    FOR v_rec IN
        SELECT
            al.sequence_number,
            al.occurred_at,
            al.actor_user_id,
            al.actor_type,
            al.action,
            al.entity_type,
            al.entity_id,
            al.payload_snapshot,
            al.ip_address,
            al.user_agent,
            al.previous_hash,
            al.current_hash
        FROM public.audit_ledger AS al
        ORDER BY al.sequence_number ASC
    LOOP
        IF v_first_seq IS NULL THEN
            v_first_seq := v_rec.sequence_number;
        END IF;
        v_count := v_count + 1;

        IF v_rec.previous_hash::text <> v_expected_prev THEN
            RETURN QUERY SELECT
                false,
                v_count,
                v_first_seq,
                v_rec.sequence_number,
                v_head_hash,
                v_rec.sequence_number,
                pg_catalog.format(
                    'previous_hash mismatch at sequence_number %s: expected %s, found %s',
                    v_rec.sequence_number,
                    v_expected_prev,
                    v_rec.previous_hash::text
                );
            RETURN;
        END IF;

        v_recomputed := pg_catalog.encode(
            pg_catalog.sha256(
                public.audit_build_preimage(
                    v_rec.previous_hash::text,
                    v_rec.actor_user_id,
                    v_rec.actor_type::text,
                    v_rec.action::text,
                    v_rec.entity_type::text,
                    v_rec.entity_id::text,
                    v_rec.payload_snapshot,
                    v_rec.ip_address,
                    v_rec.user_agent,
                    v_rec.occurred_at
                )
            ),
            'hex'
        );

        IF v_rec.current_hash::text <> v_recomputed THEN
            RETURN QUERY SELECT
                false,
                v_count,
                v_first_seq,
                v_rec.sequence_number,
                v_head_hash,
                v_rec.sequence_number,
                pg_catalog.format(
                    'current_hash mismatch at sequence_number %s: expected %s, found %s',
                    v_rec.sequence_number,
                    v_recomputed,
                    v_rec.current_hash::text
                );
            RETURN;
        END IF;

        v_expected_prev := v_rec.current_hash::text;
        v_last_seq := v_rec.sequence_number;
        v_head_hash := v_rec.current_hash;
    END LOOP;

    RETURN QUERY SELECT
        true,
        v_count,
        v_first_seq,
        v_last_seq,
        v_head_hash,
        NULL::bigint,
        NULL::text;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON TABLE public.audit_ledger FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE public.audit_ledger TO app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE public.audit_ledger TO audit_writer;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE public.audit_ledger_sequence_number_seq FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.audit_ledger_sequence_number_seq TO audit_writer;
--> statement-breakpoint
-- Transfer ownership of SECURITY DEFINER append function to dedicated NOLOGIN `audit_writer`.
-- PostgreSQL requires the new owner to hold CREATE on `public` during ALTER FUNCTION;
-- we grant and immediately revoke it in the same DDL migration so `audit_writer` holds
-- zero persistent schema-wide CREATE privileges.
GRANT CREATE ON SCHEMA public TO audit_writer;
--> statement-breakpoint
ALTER FUNCTION public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text) OWNER TO audit_writer;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM audit_writer;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text) TO app;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamptz) TO app, audit_writer;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.audit_verify_chain() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.audit_verify_chain() TO app;
