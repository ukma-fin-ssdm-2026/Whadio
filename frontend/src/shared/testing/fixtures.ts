import type { Schemas } from "../api/types";

const CREATED_AT = "2026-10-25T10:00:00Z";

export function errorBody(code: Schemas["ErrorCode"], message: string) {
  return { error: { code, message, details: [], request_id: "request" } };
}

export function workspaceSummary(
  changes: Partial<Schemas["WorkspaceSummary"]> = {},
): Schemas["WorkspaceSummary"] {
  return {
    id: "workspace",
    name: "Demo Workspace",
    is_personal: false,
    my_role: "owner",
    member_count: 2,
    notes_provider: "whadio",
    created_at: CREATED_AT,
    ...changes,
  };
}

export function workspaceRead(
  changes: Partial<Schemas["WorkspaceRead"]> = {},
): Schemas["WorkspaceRead"] {
  return {
    ...workspaceSummary(),
    default_preset: "summary",
    notes_model: "gemma4:12b-it-qat",
    ...changes,
  };
}

export function memberRead(changes: Partial<Schemas["MemberRead"]> = {}): Schemas["MemberRead"] {
  return {
    user_id: "member",
    name: "Demo Member",
    email: "member@example.test",
    role: "member",
    joined_at: CREATED_AT,
    ...changes,
  };
}

export function meetingSummary(
  changes: Partial<Schemas["MeetingSummary"]> = {},
): Schemas["MeetingSummary"] {
  return {
    id: "meeting",
    workspace_id: "workspace",
    folder_id: "folder",
    folder_revision_id: "folder-revision",
    name: "Weekly sync",
    name_is_generated: false,
    recorded_at: CREATED_AT,
    processing_state: "processed",
    recording_status: "complete",
    source_type: "extension",
    duration_seconds: 5,
    access_mode: "workspace",
    has_unnamed_speakers: false,
    ...changes,
  };
}

export function meetingRead(changes: Partial<Schemas["MeetingRead"]> = {}): Schemas["MeetingRead"] {
  return {
    ...meetingSummary(),
    created_by_user_id: "member",
    created_at: CREATED_AT,
    failure_reason: null,
    is_edited: false,
    recording_available: false,
    recording_delete_after: "2027-10-25T10:00:00Z",
    consent_confirmed_at: null,
    ...changes,
  };
}

export function noteRead(changes: Partial<Schemas["NoteRead"]> = {}): Schemas["NoteRead"] {
  return {
    id: "note",
    preset: "summary",
    provider: "whadio",
    model_name: "gemma",
    content: "Saved notes",
    created_at: CREATED_AT,
    created_by_user_id: null,
    is_current: true,
    context_meetings: [],
    ...changes,
  };
}

export function notesJobRead(
  changes: Partial<Schemas["NotesJobRead"]> = {},
): Schemas["NotesJobRead"] {
  return {
    id: "job",
    meeting_id: "meeting",
    kind: "notes",
    status: "queued",
    preset: "summary",
    provider: "whadio",
    created_at: CREATED_AT,
    ...changes,
  };
}

export function transcriptRead(
  changes: Partial<Schemas["TranscriptRead"]> = {},
): Schemas["TranscriptRead"] {
  return {
    meeting_id: "meeting",
    language: "uk",
    model_name: "whisper",
    revision: {
      id: "revision",
      revision_type: "original",
      created_at: CREATED_AT,
      edited_by_user_id: null,
      is_current: true,
    },
    original_revision_id: "revision",
    is_edited: false,
    has_unnamed_speakers: false,
    speakers: [],
    segments: [],
    ...changes,
  };
}

export function termRead(changes: Partial<Schemas["TermRead"]> = {}): Schemas["TermRead"] {
  return {
    id: "term",
    term: "Olama",
    preferred_form: "Ollama",
    description: "",
    source_meeting_id: null,
    created_by_user_id: "member",
    ...changes,
  };
}

export function page<T>(items: T[], nextCursor: string | null = null) {
  return {
    items,
    pagination: { limit: 100, next_cursor: nextCursor, has_more: nextCursor !== null },
  };
}
