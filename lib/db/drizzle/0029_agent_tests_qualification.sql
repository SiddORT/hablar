-- Agent tests, video calls and listener qualification. Additive only.

CREATE TABLE agent_tests (
    id uuid PRIMARY KEY,
    title varchar(150) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz,
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE agent_test_questions (
    id uuid PRIMARY KEY,
    test_id uuid NOT NULL REFERENCES agent_tests(id),
    position integer NOT NULL,
    kind varchar(10) NOT NULL,
    prompt varchar(2000) NOT NULL,
    -- Objective only: the answer choices, and which one (from 0) is correct.
    choices jsonb NOT NULL DEFAULT '[]',
    correct_choice integer,
    reference_answer varchar(4000) NOT NULL DEFAULT '',
    marks integer NOT NULL,
    CONSTRAINT agent_test_questions_kind_check CHECK (kind IN ('objective', 'subjective')),
    CONSTRAINT agent_test_questions_marks_check CHECK (marks > 0)
);
CREATE INDEX agent_test_questions_test_idx ON agent_test_questions (test_id, position);

-- One sitting of a test by one agent. The title and questions are copied when assigned.
CREATE TABLE agent_test_attempts (
    id uuid PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    test_id uuid NOT NULL REFERENCES agent_tests(id),
    number integer NOT NULL,
    title varchar(150) NOT NULL,
    assigned_by uuid REFERENCES users(id),
    assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    submitted_at timestamptz,
    result varchar(6),
    reviewed_by uuid REFERENCES users(id),
    reviewed_at timestamptz,
    CONSTRAINT agent_test_attempts_result_check CHECK (result IN ('Passed', 'Failed')),
    CONSTRAINT agent_test_attempts_order_check CHECK (result IS NULL OR submitted_at IS NOT NULL),
    CONSTRAINT agent_test_attempts_number_unique UNIQUE (agent_id, test_id, number)
);
-- At most one attempt of a test is waiting on the agent or the admin.
CREATE UNIQUE INDEX agent_test_attempts_open_unique
    ON agent_test_attempts (agent_id, test_id) WHERE result IS NULL;

CREATE TABLE agent_test_attempt_questions (
    id uuid PRIMARY KEY,
    attempt_id uuid NOT NULL REFERENCES agent_test_attempts(id),
    position integer NOT NULL,
    kind varchar(10) NOT NULL,
    prompt varchar(2000) NOT NULL,
    choices jsonb NOT NULL DEFAULT '[]',
    correct_choice integer,
    reference_answer varchar(4000) NOT NULL DEFAULT '',
    marks integer NOT NULL,
    answer_choice integer,
    answer_text varchar(5000),
    awarded_marks integer,
    CONSTRAINT agent_test_attempt_questions_awarded_check CHECK (awarded_marks BETWEEN 0 AND marks)
);
CREATE INDEX agent_test_attempt_questions_attempt_idx ON agent_test_attempt_questions (attempt_id, position);

-- A submitted attempt's answers, and a reviewed attempt's result, never change.
CREATE FUNCTION agent_test_attempts_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.result IS NOT NULL
       OR (OLD.submitted_at IS NOT NULL AND NEW.submitted_at IS DISTINCT FROM OLD.submitted_at) THEN
        RAISE EXCEPTION 'Test attempts are kept as they were submitted and reviewed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER agent_test_attempts_no_rewrites BEFORE UPDATE OR DELETE ON agent_test_attempts
    FOR EACH ROW EXECUTE FUNCTION agent_test_attempts_final();

CREATE TABLE agent_video_calls (
    id uuid PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    url varchar(500) NOT NULL,
    added_by uuid REFERENCES users(id),
    added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    done_by uuid REFERENCES users(id),
    done_at timestamptz,
    -- Set when a newer link took this one's place before the call was held.
    replaced_at timestamptz
);
CREATE UNIQUE INDEX agent_video_calls_open_unique
    ON agent_video_calls (agent_id) WHERE done_at IS NULL AND replaced_at IS NULL;
CREATE INDEX agent_video_calls_agent_idx ON agent_video_calls (agent_id, added_at);

-- Every qualification decision. The latest one for an agent is in force.
CREATE TABLE agent_qualification_decisions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    qualified boolean NOT NULL,
    decided_by uuid REFERENCES users(id),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX agent_qualification_decisions_agent_idx ON agent_qualification_decisions (agent_id, id);

CREATE TRIGGER agent_qualification_decisions_no_changes BEFORE UPDATE OR DELETE ON agent_qualification_decisions
    FOR EACH ROW EXECUTE FUNCTION training_history_immutable();
CREATE TRIGGER agent_qualification_decisions_no_truncate BEFORE TRUNCATE ON agent_qualification_decisions
    FOR EACH STATEMENT EXECUTE FUNCTION training_history_immutable();
