"""Real-Time AI Sales Call Copilot — python-agent's endpoints, called by
backend/src/call-copilot's NestJS module (session lifecycle, GridFS storage,
and Socket.IO relay all live there; this side only ever does one thing per
call: transcribe a segment, fetch context once, analyze a window, summarize
the whole call, or generate an end-of-call coaching report).
"""

import logging
from typing import Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.agent.call_copilot_analysis import (
    analyze_call_segment,
    generate_coaching_report,
    localize_voice_script,
    summarize_call,
)
from app.agent.governance import config as governance_config
from app.billing import attribution
from app.agent.call_intelligence import evaluate_call, legacy_fields
from app.agent.call_discussion import discuss_call
from app.agent.coach_narration import translate_narration
from app.config import settings
from app.integrations.sarvam_client import (
    SUPPORTED_LANGUAGES,
    SarvamApiError,
    download_batch_job_result,
    get_batch_job_status,
    start_batch_transcription,
    transcribe_audio,
)
from app.memory.rate_limiter import allow as rate_limit_allow
from app.observability import service_usage
from app.rag.embeddings import embed
from app.rag.retriever import retrieve_call_recordings
from app.rag.splitter import split_text
from app.rag.vector_store import delete_by_document_id, upsert_chunks
from app.security import get_current_user
from app.tools.business_search_tool import run as business_search_run

logger = logging.getLogger(__name__)
router = APIRouter()

# Same "a voice utterance is a short chat turn" sizing rationale as
# routes/voice.py, scaled down — a call-copilot segment is a ~6-8 second
# clip (see the frontend's stop/restart MediaRecorder cadence), not a full
# chat-turn-length utterance.
_MAX_SEGMENT_BYTES = 5 * 1024 * 1024

# Deterministic prefix for a call session's Qdrant document_id — lets
# /call-copilot/index re-index the same session idempotently (delete then
# re-upsert, never accumulating stale duplicate chunks) and lets /search
# recover the sessionId from a hit's document_id with no extra payload field.
_CALL_DOCUMENT_ID_PREFIX = "call_session:"


def _record_speech(user: dict, service: str, audio_bytes: int, *, success: bool, characters: int | None = None) -> None:
    execution = attribution.from_token(user)
    service_usage.record(
        organization_id=user.get("organizationId"),
        user_id=user["sub"],
        provider="sarvam",
        service=service,
        model=settings.sarvam_stt_model,
        input_unit="audio_bytes",
        input_quantity=audio_bytes,
        output_unit=None if characters is None else "characters",
        output_quantity=characters,
        success=success,
        execution_ref=execution["execution_ref"] or execution["request_id"],
    )


class ContextRequest(BaseModel):
    sessionId: str
    query: str
    # The backend reads the picked customer itself, by id, and asks here only for Business Knowledge.
    source: Literal["all", "business_knowledge"] = "all"
    dealId: str | None = None
    contactId: str | None = None


class ContextResponse(BaseModel):
    contextBlob: str


@router.post("/call-copilot/context", response_model=ContextResponse)
def get_context(body: ContextRequest, user: dict = Depends(get_current_user)):
    """Fetched ONCE at call start (see call-copilot.service.ts) — never
    re-fetched mid-call. Reuses business_search_tool.run() directly as a
    plain function call (no execute_tool()/tool-loop round trip needed,
    same as this tool's own docstring already documents it's built for),
    which already merges CRM + shared documents + business knowledge +
    Mem0 memory into one context blob."""
    tool_input = {"query": body.query, "source": body.source}
    context = {"user_id": user["sub"], "organization_id": user.get("organizationId")}
    if governance_config.ENABLED:
        from app.agent.governance import gate

        # The organization's policy on this search, which doesn't go through
        # execute_tool here. Refused: the call starts with no context.
        if gate.check_cached_read("search_business_context", tool_input, context, cached=False) is not None:
            return ContextResponse(contextBlob="")
    result = business_search_run(tool_input, context)
    return ContextResponse(contextBlob=result)


class TranscribeResponse(BaseModel):
    transcript: str


@router.post("/call-copilot/transcribe", response_model=TranscribeResponse)
async def transcribe_segment(
    audio: UploadFile = File(...),
    languageCode: str = Form(...),
    user: dict = Depends(get_current_user),
):
    content = await audio.read()
    if not content:
        # An empty/silent segment is normal (a pause in conversation) — not
        # an error, just nothing to transcribe this cycle.
        return TranscribeResponse(transcript="")
    if len(content) > _MAX_SEGMENT_BYTES:
        raise HTTPException(422, "Audio segment too large.")

    try:
        result = transcribe_audio(content, audio.filename or "segment", audio.content_type or "", languageCode)
    except SarvamApiError as err:
        _record_speech(user, "speech_to_text", len(content), success=False)
        raise HTTPException(err.status_code or 502, err.user_message) from None

    _record_speech(user, "speech_to_text", len(content), success=True, characters=len(result["transcript"] or ""))
    return TranscribeResponse(transcript=result["transcript"])


class AnalyzeRequest(BaseModel):
    sessionId: str
    contextBlob: str
    transcriptWindow: str
    alreadyDetected: list[str] = []
    # "live": both throttle gates apply (real-time pacing). "batch": the
    # interval gate is skipped — an uploaded recording's analysis passes run
    # in a tight loop over an already-complete transcript, not paced against
    # a live clock, so there's no "wait for the next interval" to obey. The
    # min-new-words gate still applies in both modes (a near-empty window
    # isn't worth a Claude call either way). Defaults to "live" so every
    # existing caller's behavior is byte-for-byte unchanged.
    mode: Literal["live", "batch"] = "live"


class AnalyzeResponse(BaseModel):
    skipped: bool
    sentiment: str | None = None
    events: list[dict] = []
    recommendations: list[dict] = []


@router.post("/call-copilot/analyze", response_model=AnalyzeResponse)
def analyze(body: AnalyzeRequest, user: dict = Depends(get_current_user)):
    """The throttle decision lives HERE, not in NestJS — rate_limiter.allow()
    is Redis infra this app already owns, so backend just calls this after
    every new transcribed segment and trusts the response to say whether
    anything actually ran. Two independent gates for live mode, both must
    pass: (1) at most one real analysis per call_copilot_analysis_interval_seconds
    for this session, (2) at least call_copilot_min_new_words of new
    transcript this cycle — a silent stretch of a call shouldn't burn a
    Claude call just because the clock ran out. Batch mode (uploaded
    recordings) skips gate (1) — see AnalyzeRequest.mode."""
    word_count = len(body.transcriptWindow.split())
    if word_count < settings.call_copilot_min_new_words:
        return AnalyzeResponse(skipped=True)

    if body.mode == "live" and not rate_limit_allow(
        f"call_copilot_analysis:{body.sessionId}",
        1,
        settings.call_copilot_analysis_interval_seconds,
    ):
        return AnalyzeResponse(skipped=True)

    try:
        result = analyze_call_segment(
            body.contextBlob,
            body.transcriptWindow,
            body.alreadyDetected,
            organization_id=user.get("organizationId"),
            user_id=user["sub"],
            **attribution.from_token(user),
        )
    except Exception:
        logger.exception("Call copilot analysis failed for session %s", body.sessionId)
        # A failed analysis cycle must never take down the call session —
        # the transcript keeps flowing either way; this cycle's coaching
        # signals are just skipped, same as a throttled one from the
        # frontend's point of view (see call-copilot.gateway.ts's
        # 'call:warning' handling).
        return AnalyzeResponse(skipped=True)

    return AnalyzeResponse(
        skipped=False,
        sentiment=result.get("sentiment"),
        events=result.get("events", []),
        recommendations=result.get("recommendations", []),
    )


class SummarizeRequest(BaseModel):
    sessionId: str
    contextBlob: str
    fullTranscript: str
    detectedEvents: list[str] = []


class SummarizeResponse(BaseModel):
    headline: str
    outcome: str
    summaryPoints: list[str]
    customerNeeds: list[str]
    concernsRaised: list[str]
    keyTakeaways: list[str]
    followUpActions: list[dict]


@router.post("/call-copilot/summarize", response_model=SummarizeResponse)
def summarize(body: SummarizeRequest, user: dict = Depends(get_current_user)):
    if not body.fullTranscript.strip():
        return SummarizeResponse(
            headline="No speech was transcribed during this call.",
            outcome="not_applicable",
            summaryPoints=[],
            customerNeeds=[],
            concernsRaised=[],
            keyTakeaways=[],
            followUpActions=[],
        )

    result = summarize_call(
        body.contextBlob,
        body.fullTranscript,
        body.detectedEvents,
        organization_id=user.get("organizationId"),
        user_id=user["sub"],
        **attribution.from_token(user),
    )
    return SummarizeResponse(
        headline=result.get("headline", ""),
        outcome=result.get("outcome", "not_applicable"),
        summaryPoints=result.get("summaryPoints", []),
        customerNeeds=result.get("customerNeeds", []),
        concernsRaised=result.get("concernsRaised", []),
        keyTakeaways=result.get("keyTakeaways", []),
        followUpActions=result.get("followUpActions", []),
    )


class CoachRequest(BaseModel):
    sessionId: str
    contextBlob: str
    fullTranscript: str
    detectedEvents: list[str] = []
    summary: str = ""


class CoachCategoryScore(BaseModel):
    category: str
    score: int
    rationale: str


class CoachKeyMoment(BaseModel):
    momentType: str
    text: str
    recommendation: str
    relatedEventText: str


class CoachResponse(BaseModel):
    categoryScores: list[CoachCategoryScore]
    whatWentWell: list[str]
    whatToImprove: list[str]
    whatWouldHaveDoneDifferently: list[str]
    nextCallFocus: list[str]
    keyMoments: list[CoachKeyMoment]
    coachingSummary: str
    voiceScript: str


@router.post("/call-copilot/coach", response_model=CoachResponse)
def coach(body: CoachRequest, user: dict = Depends(get_current_user)):
    if not body.fullTranscript.strip():
        return CoachResponse(
            categoryScores=[],
            whatWentWell=[],
            whatToImprove=[],
            whatWouldHaveDoneDifferently=[],
            nextCallFocus=[],
            keyMoments=[],
            coachingSummary="No speech was transcribed during this call, so there's nothing to coach on.",
            voiceScript="There wasn't any speech captured on this call, so I don't have anything to coach you on this time.",
        )

    result = generate_coaching_report(
        body.contextBlob,
        body.fullTranscript,
        body.detectedEvents,
        body.summary,
        organization_id=user.get("organizationId"),
        user_id=user["sub"],
        **attribution.from_token(user),
    )
    return CoachResponse(
        categoryScores=result.get("categoryScores", []),
        whatWentWell=result.get("whatWentWell", []),
        whatToImprove=result.get("whatToImprove", []),
        whatWouldHaveDoneDifferently=result.get("whatWouldHaveDoneDifferently", []),
        nextCallFocus=result.get("nextCallFocus", []),
        keyMoments=result.get("keyMoments", []),
        coachingSummary=result.get("coachingSummary", ""),
        voiceScript=result.get("voiceScript", ""),
    )



# --- Call Intelligence: the one evaluation every call goes through ---------------------
#
# Live calls, uploaded recordings and phone calls (Plivo / Twilio) all come here from
# CallCopilotService.runCoaching with the same shape: numbered transcript lines with
# their time into the call and speaker. See app.agent.call_intelligence for the stages.


class EvaluateLine(BaseModel):
    id: str
    at: float | None = None
    speaker: str | None = None
    text: str


class EvaluateMeta(BaseModel):
    # live | upload | phone — the three kinds of recording, one evaluation.
    category: Literal["live", "upload", "phone"]
    categoryLabel: str = ""
    durationSeconds: float | None = None
    languageCode: str | None = None
    speakersSeparated: bool = False


class EvaluateRequest(BaseModel):
    sessionId: str
    lines: list[EvaluateLine]
    meta: EvaluateMeta
    contextBlob: str = ""
    detectedEvents: list[str] = []
    summary: str = ""


@router.post("/call-copilot/evaluate")
def evaluate(body: EvaluateRequest, user: dict = Depends(get_current_user)) -> dict:
    """The full report, plus the same thing in the AI Coach's earlier fields (which the
    Dialer, the spoken coach and the Call Library read)."""
    evaluation = evaluate_call(
        [line.model_dump() for line in body.lines],
        body.meta.model_dump(),
        body.contextBlob,
        body.detectedEvents,
        body.summary,
        organization_id=user.get("organizationId"),
        user_id=user["sub"],
        **attribution.from_token(user),
    )
    return {"evaluation": evaluation, **legacy_fields(evaluation)}

class DiscussTurn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=8000)
    # The coach's earlier replies: what kind of reply each was, and whether it was a role-play line.
    intent: str | None = None
    roleplay: str | None = None


class DiscussRequest(BaseModel):
    sessionId: str
    # Empty only for the opening coaching (mode="opening").
    question: str = Field("", max_length=2000)
    mode: Literal["opening"] | None = None
    language: str | None = None
    byVoice: bool = False
    lines: list[EvaluateLine]
    # The ranked coaching brief NestJS builds from the saved review (backend coaching-brief.ts), and the call's facts.
    brief: dict = {}
    # A raw saved report, for a caller that sends no brief.
    report: dict = {}
    meta: dict = {}
    # Who is asking (the salesperson, or a manager about their call).
    asker: dict = {}
    # The salesperson's earlier reviewed calls, worked out from saved reviews (coachingHistory).
    longitudinal: dict = {}
    # What this conversation has covered so far (coachState).
    state: dict = {}
    history: list[DiscussTurn] = []
    request_id: str = ""


@router.post("/call-copilot/discuss")
def discuss(body: DiscussRequest, user: dict = Depends(get_current_user)) -> dict:
    """One reply from the AI Coach in a conversation about one reviewed call: the kind of
    reply the person needs, from the call's own transcript and review, with every quote
    checked against the transcript (app.agent.call_discussion)."""
    try:
        return discuss_call(
            body.question,
            [line.model_dump() for line in body.lines],
            body.brief,
            body.meta,
            [t.model_dump() for t in body.history],
            state=body.state,
            longitudinal=body.longitudinal,
            mode=body.mode,
            language=body.language,
            by_voice=body.byVoice,
            asker=body.asker,
            report=body.report or None,
            organization_id=user.get("organizationId"),
            user_id=user["sub"],
            request_id=body.request_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    except Exception as exc:  # noqa: BLE001 - worded for the person; the cause is logged
        logger.warning("Call discussion for session %s failed: %s", body.sessionId, exc)
        raise HTTPException(status_code=502, detail="Haive couldn't answer about this call right now. Please try again.") from None


class NarrationSection(BaseModel):
    id: str = Field(..., min_length=1, max_length=40)
    title: str = Field("", max_length=120)
    text: str = Field(..., min_length=1, max_length=20000)


class VoiceScriptRequest(BaseModel):
    sessionId: str
    languageCode: str
    # The complete narration NestJS built from the saved report (coach-narration.ts). When given,
    # every section is rewritten in the language; without it, the earlier short script is written.
    sections: list[NarrationSection] = Field(default_factory=list, max_length=12)
    overallScore: float | None = None
    categoryScores: list[CoachCategoryScore] = []
    whatWentWell: list[str] = []
    whatToImprove: list[str] = []
    whatWouldHaveDoneDifferently: list[str] = []
    nextCallFocus: list[str] = []
    coachingSummary: str = ""
    voiceScript: str = ""


class VoiceScriptResponse(BaseModel):
    languageCode: str
    voiceScript: str
    sections: list[NarrationSection] = []


@router.post("/call-copilot/voice-script", response_model=VoiceScriptResponse)
def voice_script(body: VoiceScriptRequest, user: dict = Depends(get_current_user)):
    """Rewrites an existing coaching report as a spoken script in the chosen
    language — see call_copilot_analysis.localize_voice_script. The result is
    then spoken by the existing /voice/speak (Sarvam TTS) with the same
    languageCode."""
    if body.languageCode not in SUPPORTED_LANGUAGES:
        raise HTTPException(status_code=400, detail=f"'{body.languageCode}' is not a supported voice language.")

    if body.sections:
        try:
            sections = translate_narration(
                body.languageCode,
                [s.model_dump() for s in body.sections],
                organization_id=user.get("organizationId"),
                user_id=user["sub"],
                **attribution.from_token(user),
            )
        except Exception as exc:  # noqa: BLE001 - worded for the person; the cause is logged
            logger.warning("Coach narration %s for session %s failed: %s", body.languageCode, body.sessionId, exc)
            raise HTTPException(status_code=502, detail="The AI Coach report couldn't be prepared in this language. Please try again.") from None
        return VoiceScriptResponse(
            languageCode=body.languageCode,
            voiceScript=" ".join(s["text"] for s in sections),
            sections=[NarrationSection(**s) for s in sections],
        )

    script = localize_voice_script(
        body.languageCode,
        body.model_dump(),
        organization_id=user.get("organizationId"),
        user_id=user["sub"],
        **attribution.from_token(user),
    )
    if not script:
        raise HTTPException(status_code=502, detail="Could not prepare the spoken coaching. Please try again.")
    return VoiceScriptResponse(languageCode=body.languageCode, voiceScript=script)


# --- Uploaded recordings (batch STT) --------------------------------------
#
# A whole pre-recorded call is orders of magnitude longer than the ~7s clips
# /call-copilot/transcribe above is sized for (Sarvam's sync endpoint is
# documented as "for quick responses under 30 seconds") — these two routes
# instead drive Sarvam's separate Batch STT API (files up to 2 hours, see
# sarvam_client.py's own comment). Job creation/upload/start is fast (well
# under NestJS's 60s HttpModule timeout); the actual transcription happens
# asynchronously on Sarvam's side, polled by the second route — never one
# long-blocking request.


class UploadTranscribeJobResponse(BaseModel):
    jobId: str


@router.post("/call-copilot/upload/transcribe-job", response_model=UploadTranscribeJobResponse)
async def create_upload_transcribe_job(
    audio: UploadFile = File(...),
    languageCode: str = Form(...),
    user: dict = Depends(get_current_user),
):
    content = await audio.read()
    if not content:
        raise HTTPException(422, "The uploaded recording is empty.")

    try:
        # The SDK uploads the whole recording to Sarvam synchronously — up to
        # two hours of audio for a long phone call. Run it on a worker thread
        # so it never blocks the event loop (and every other AI request) meanwhile.
        job_id = await run_in_threadpool(start_batch_transcription, content, audio.filename or "recording", languageCode)
    except SarvamApiError as err:
        _record_speech(user, "speech_to_text_batch", len(content), success=False)
        raise HTTPException(err.status_code or 502, err.user_message) from None

    _record_speech(user, "speech_to_text_batch", len(content), success=True)
    logger.info("call-copilot transcribe-job started: job=%s bytes=%d language=%s", job_id, len(content), languageCode)
    return UploadTranscribeJobResponse(jobId=job_id)


class UploadTranscribeSegment(BaseModel):
    sequence: int
    text: str
    speaker: str | None = None
    startSeconds: float | None = None
    endSeconds: float | None = None


class UploadTranscribeJobStatusResponse(BaseModel):
    status: Literal["processing", "completed", "failed"]
    segments: list[UploadTranscribeSegment] = []
    error: str | None = None


@router.get("/call-copilot/upload/transcribe-job/{job_id}", response_model=UploadTranscribeJobStatusResponse)
def get_upload_transcribe_job(job_id: str, user: dict = Depends(get_current_user)):
    """NestJS polls this every ~8-10s (see call-copilot-upload.service.ts).
    Only downloads the actual result once Sarvam reports the job complete —
    every earlier poll is a cheap status-only check."""
    try:
        status = get_batch_job_status(job_id)
    except SarvamApiError as err:
        raise HTTPException(err.status_code or 502, err.user_message) from None

    if status["state"] == "failed":
        return UploadTranscribeJobStatusResponse(status="failed", error=status["errorMessage"] or "Transcription failed.")
    if status["state"] == "processing":
        return UploadTranscribeJobStatusResponse(status="processing")

    try:
        result = download_batch_job_result(job_id)
    except SarvamApiError as err:
        raise HTTPException(err.status_code or 502, err.user_message) from None

    if result["entries"]:
        segments = [
            UploadTranscribeSegment(
                sequence=i,
                text=e["text"],
                speaker=e["speaker"],
                startSeconds=e["startSeconds"],
                endSeconds=e["endSeconds"],
            )
            for i, e in enumerate(result["entries"])
        ]
    else:
        # Diarization wasn't requested/available — fall back to the single
        # whole-file transcript as one segment, same shape either way.
        segments = [UploadTranscribeSegment(sequence=0, text=result["transcript"])]

    return UploadTranscribeJobStatusResponse(status="completed", segments=segments)


# --- Qdrant indexing + search (Call Library) ------------------------------


class IndexCallRequest(BaseModel):
    sessionId: str
    fullTranscript: str
    # Pre-joined by NestJS from headline + summaryPoints + keyTakeaways —
    # this route stays agnostic to the summary's exact shape.
    summaryText: str
    recordedAt: str


class IndexCallResponse(BaseModel):
    vectorDocumentId: str
    chunkCount: int


@router.post("/call-copilot/index", response_model=IndexCallResponse)
def index_call_session(body: IndexCallRequest, user: dict = Depends(get_current_user)):
    """Called from CallCopilotService.endSession() (fire-and-forget, both the
    live and uploaded-recording paths converge there) — indexes the call's
    transcript and summary into the shared Qdrant collection so it surfaces
    in the Call Library's search. Reuses split_text/embed/upsert_chunks
    completely unchanged; only the source_type values are new."""
    organization_id = user.get("organizationId")
    document_id = f"{_CALL_DOCUMENT_ID_PREFIX}{body.sessionId}"
    # Deterministic id -> re-indexing (e.g. a re-run) overwrites cleanly
    # instead of accumulating duplicate chunks from a prior index call.
    delete_by_document_id(document_id)

    chunk_count = 0
    transcript_chunks = split_text(body.fullTranscript) if body.fullTranscript.strip() else []
    if transcript_chunks:
        upsert_chunks(
            document_id,
            user["sub"],
            f"Call — {body.recordedAt}",
            transcript_chunks,
            embed(transcript_chunks),
            source_type="call_recording",
            organization_id=organization_id,
        )
        chunk_count += len(transcript_chunks)

    summary_chunks = split_text(body.summaryText) if body.summaryText.strip() else []
    if summary_chunks:
        upsert_chunks(
            document_id,
            user["sub"],
            f"Call Summary — {body.recordedAt}",
            summary_chunks,
            embed(summary_chunks),
            source_type="call_recording_summary",
            organization_id=organization_id,
        )
        chunk_count += len(summary_chunks)

    return IndexCallResponse(vectorDocumentId=document_id, chunkCount=chunk_count)


class SearchCallsRequest(BaseModel):
    query: str


class SearchCallHit(BaseModel):
    sessionId: str
    score: float
    snippet: str
    sourceType: str


class SearchCallsResponse(BaseModel):
    hits: list[SearchCallHit]


@router.post("/call-copilot/search", response_model=SearchCallsResponse)
def search_calls(body: SearchCallsRequest, user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(400, "organizationId is required")

    raw_hits = retrieve_call_recordings(body.query, organization_id, user["sub"])
    hits: list[SearchCallHit] = []
    seen_sessions: set[str] = set()
    for hit in raw_hits:
        document_id = hit.get("document_id", "")
        if not document_id.startswith(_CALL_DOCUMENT_ID_PREFIX):
            continue
        session_id = document_id[len(_CALL_DOCUMENT_ID_PREFIX):]
        # One session can match on both a transcript chunk AND a summary
        # chunk — keep only the highest-scoring hit per session, since the
        # Library shows one row per call, not one row per matched chunk.
        if session_id in seen_sessions:
            continue
        seen_sessions.add(session_id)
        hits.append(
            SearchCallHit(
                sessionId=session_id,
                score=hit.get("score", 0.0),
                snippet=(hit.get("text") or "")[:280],
                sourceType=hit.get("source_type", "call_recording"),
            )
        )

    return SearchCallsResponse(hits=hits)
