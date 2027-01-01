import { z } from "zod";
import { ExternalRelayError } from "./client";
import { prepareInboundMedia, previewImageContent, type InboundFile } from "./mediaInput";
import { hasInboundMedia, hasVideoMedia, inboundMediaMime, isInboundImage, isInboundVideo, MAX_INPUT_MEDIA_REFS, maxInputMediaTotalBytes, normalizeInputMediaDescriptor, validateMediaInput, type InputMedia, type MediaRequest } from "./mediaInputValidation";
import type { PairedRelay } from "./store";
import { canonical, type ToolProjection } from "./toolLoop";

const MAX_TOOL_MEDIA_REFS = 10;
type PreviewRef = { ref: string; noteIndex: number };
const imageLimitNote = `Image unavailable: request_image_limit (maximum ${MAX_TOOL_MEDIA_REFS} tool images per request).`;
const descriptor = z.object({
  ref: z.string().max(64).optional(), kind: z.string().max(32),
  availability: z.enum(["ready", "too_large", "unsupported_type", "missing", "protected"]),
  reason: z.literal("request_image_limit").optional().catch(undefined),
  mime_type: z.string().max(100).optional(), byte_size: z.number().optional(),
  filename: z.string().max(256).optional(), expires_at: z.string().max(64).optional(),
});
const safeCauses = new Set(["not_found", "protected", "too_large", "unsupported_media_type", "malformed", "media_unavailable", "download_deadline", "unauthorized", "rate_limited", "insufficient_space"]);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Request-local files, shared byte budget with inbound originals, and no URL path.
 * Only already authorized read projections enter here; no tool output is stored. */
export function createToolResultMedia(relay: Pick<PairedRelay, "api_base" | "credential">, request: MediaRequest, runDir: string,
  options: Parameters<typeof prepareInboundMedia>[3] & { authorizeInbound?: () => void },
  inbound?: Pick<Awaited<ReturnType<typeof prepareInboundMedia>>, "files" | "dispose"> & {
    skipped?: { ref: string; reason: string }[];
  }) {
  const initialFiles = inbound?.files ?? [];
  const lifetime = new AbortController();
  options = { ...options, signal: AbortSignal.any([options.signal, lifetime.signal]) };
  const initial = validateMediaInput(request);
  const identityOf = (media: unknown) => {
    const parsed = descriptor.safeParse(media);
    return canonical(parsed.success ? parsed.data : media);
  };
  const seen = new Map(initial.map(media => [media.ref, identityOf(media)]));
  let toolImages = 0, toolVideos = 0;
  // A counted ref has no entry until attempted. Null marks a download in progress.
  const outcomes = new Map<string, string | null>(initial.map(media => [media.ref, "Image supplied as inbound media."]));
  let bytes = initial.reduce((sum, media) => sum + (media.byte_size ?? 0), 0);
  const files: InboundFile[] = [];
  const expiry = new Map(initial.map(media => [media.ref, Date.parse(media.expires_at ?? "")]));
  const now = options.now ?? Date.now;
  const frameRefs = new Set<string>();
  const videoRefs = new Set<string>();
  for (const media of initial) if (media.kind === "video" || isInboundVideo(media.mime_type)) {
    videoRefs.add(media.ref); outcomes.set(media.ref, "Video supplied as inbound media.");
  }
  const seedRefs = new Set(initialFiles.filter(file => isInboundImage(file.mime_type)).map(file => file.ref));
  const hasSeed = seedRefs.has.bind(seedRefs);
  const requestClosed = () => disposed || options.signal.aborted || now() >= options.deadlineAt;
  seedRefs.has = ref => !requestClosed() && hasSeed(ref) && (expiry.get(ref) ?? 0) > now();
  const availableFiles = new Map(initialFiles.map(file => [file.ref, file]));
  const inboundRefs = new Set(initialFiles.map(file => file.ref));
  const resultRefs = new WeakMap<ToolProjection, PreviewRef[]>();
  const previews = new Map<string, ReturnType<typeof previewImageContent>>();
  let disposed = false;
  let disposing: Promise<void> | undefined;
  const owned: { dispose: () => Promise<void> }[] = inbound ? [inbound] : [];
  const processed = new WeakSet<ToolProjection>();
  const check = () => { options.signal.throwIfAborted(); options.authorize(); if (disposed) throw new ExternalRelayError("media_unavailable", 422); if (now() >= options.deadlineAt) throw new ExternalRelayError("lease_lost", 409); };
  // validateMediaInput already counted these refs and reserved their bytes
  // above. Fetching one uses no additional tool-result slot.
  const originals = new Map(initial.map(item => [item.ref, item]));
  const pending = new Map<string, Promise<void>>();
  const lateRefusals = new Map<string, string>();
  function refusal(ref: string) {
    const item = originals.get(ref);
    if ((expiry.get(ref) ?? Infinity) <= now()) return "media_ref_expired";
    const skipped = inbound?.skipped?.find(row => row.ref === ref);
    if (skipped) return skipped.reason;
    if (lateRefusals.has(ref)) return lateRefusals.get(ref);
    if (item && item.availability !== "ready") return item.availability === "unsupported_type" ? "unsupported_media_type" : item.availability;
  }
  function deferred(ref: string) {
    const item = originals.get(ref);
    return item?.availability === "ready" && isInboundImage(inboundMediaMime(item, request.features)) && !availableFiles.has(ref) && !refusal(ref);
  }
  async function download(ref: string, authorize: () => void, authorizeDownload?: () => Promise<void>) {
    const source = inbound;
    const item = originals.get(ref)!;
    const projection: MediaRequest = { request_id: request.request_id, lease_id: request.lease_id, features: request.features,
      input: { respond_to: "inbound", conversation: [{ id: "inbound", reply_to: null, media: [item] }], documents: [] } };
    const guard = () => {
      check(); options.authorizeInbound?.(); authorize();
      if (source !== inbound) throw new ExternalRelayError("media_ref_unavailable", 422);
      if ((expiry.get(ref) ?? 0) <= now()) throw new ExternalRelayError("media_ref_expired", 422);
    };
    const prepared = await prepareInboundMedia(relay, projection, runDir, {
      ...options, seenMessageIds: undefined, skipRejected: false, authorize: guard, authorizeDownload,
    }).catch(error => {
      guard();
      if (error instanceof ExternalRelayError && (error.code === "too_large" || error.code === "unsupported_media_type"))
        lateRefusals.set(ref, error.code);
      if (error instanceof ExternalRelayError && error.code !== "lease_lost" && !safeCauses.has(error.code))
        throw new ExternalRelayError("media_ref_unavailable", 422);
      throw error;
    });
    try {
      guard();
      const file = prepared.files[0];
      if (!file?.snapshot || file.ref !== ref || !isInboundImage(file.mime_type)) throw new ExternalRelayError("media_ref_unavailable", 422);
      owned.push(prepared);
      inboundRefs.add(ref);
      availableFiles.set(ref, file);
      seedRefs.add(ref);
    } catch (error) { await prepared.dispose(); throw error; }
  }
  async function resolve(ref: string, authorize: () => void, authorizeDownload?: () => Promise<void>) {
    check(); authorize();
    if (!deferred(ref)) return;
    let task = pending.get(ref);
    if (!task) {
      task = download(ref, authorize, authorizeDownload).finally(() => pending.delete(ref));
      pending.set(ref, task);
    }
    await task;
    check(); authorize();
  }
  function attachment(ref: string) {
    check();
    const reason = refusal(ref);
    if (reason) throw new ExternalRelayError(reason, 422);
    const file = availableFiles.get(ref);
    if (!file?.snapshot) throw new ExternalRelayError("media_ref_unavailable", 422);
    return file;
  }
  return {
    files, seedRefs: seedRefs as ReadonlySet<string>,
    deferredSeeds: {
      has: (ref: string) => !frameRefs.has(ref) && deferred(ref),
      fetch: (ref: string, signal: AbortSignal, authorizeDownload?: () => Promise<void>) =>
        resolve(ref, () => signal.throwIfAborted(), authorizeDownload),
    },
    attachment,
    async prepareAttachments(refs: string[], authorize: () => void, current: () => boolean) {
      for (const ref of refs) if (!deferred(ref)) attachment(ref);
      for (const ref of refs) {
        if (!current()) return;
        await resolve(ref, authorize);
      }
    },
    replaceInbound(next: NonNullable<typeof inbound>) {
      check();
      inbound = next;
      for (const ref of inboundRefs) {
        availableFiles.delete(ref); seedRefs.delete(ref); previews.delete(ref);
      }
      inboundRefs.clear();
      for (const file of next.files) {
        lateRefusals.delete(file.ref);
        inboundRefs.add(file.ref); availableFiles.set(file.ref, file);
        if (isInboundImage(file.mime_type)) seedRefs.add(file.ref);
      }
      owned.push(next);
    },
    seedRefusal(ref: string) {
      if (frameRefs.has(ref)) return "video_frame_seed_unsupported";
      return refusal(ref) ?? (requestClosed() ? "lease_lost" : "media_ref_unavailable_or_expired");
    },
    async collect(results: readonly ToolProjection[]) {
      for (const result of results) {
        if (processed.has(result)) continue;
        processed.add(result);
        if (result.effect === "action" || result.status !== "ok" || !result.output) continue;
        check();
        let output: unknown;
        try { output = JSON.parse(result.output); } catch { continue; }
        if (!object(output)) continue;
        const candidates: unknown[] = Array.isArray(output.media) ? [...output.media] : [];
        if (Array.isArray(output.selected_frames)) for (const frame of output.selected_frames)
          {
          const file = object(frame) ? frame.file : undefined;
          if (object(file) && typeof file.ref === "string") frameRefs.add(file.ref);
          candidates.push(file);
        }
        if (!candidates.length) {
          if (result.tool === "get_profile_photo") result.media_notes = ["Image unavailable: no request-local media ref was returned."];
          continue;
        }
        const notes: string[] = [];
        const refs: PreviewRef[] = []; resultRefs.set(result, refs);
        for (const [index, candidate] of candidates.entries()) {
          // Beyond the result cap, only account for ready photos already issued
          // by the service. Stop scanning as soon as the request is full.
          const overflow = index >= MAX_TOOL_MEDIA_REFS;
          if (overflow) {
            if (toolImages >= MAX_TOOL_MEDIA_REFS || !hasInboundMedia(request)) break;
            if (!object(candidate) || candidate.kind !== "photo" || candidate.availability !== "ready"
              || typeof candidate.ref !== "string" || !candidate.ref || seen.has(candidate.ref)) continue;
          }
          check();
          const parsed = descriptor.safeParse(candidate);
          if (!parsed.success) {
            if (!overflow) notes.push("Image unavailable: malformed media descriptor.");
            continue;
          }
          const media = parsed.data;
          // A negotiated video original is downloaded like a photo and handed
          // over by local path; it has no image preview and is never a seed.
          const video = media.kind === "video" && hasVideoMedia(request);
          const label = media.kind === "video" ? "Video" : "Image";
          if (media.availability !== "ready") {
            notes.push(media.availability === "missing" && media.reason === "request_image_limit"
              ? imageLimitNote : `${label} unavailable: ${media.availability}.`);
            continue;
          }
          if (media.kind !== "photo" && !video) {
            const retryForFrames = result.tool === "get_media" && result.arguments?.transcribe === true
              && media.kind === "document" && isInboundVideo(media.mime_type)
              && (output.selected_frames === undefined || (Array.isArray(output.selected_frames) && output.selected_frames.length === 0));
            notes.push(retryForFrames
              ? "Only the file was returned. To request frames, call get_media again with frame_percentages and without transcribe."
              : `${label} unavailable: unsupported_media_type.`);
            continue;
          }
          if (!media.ref) { notes.push(`${label} unavailable: missing media ref.`); continue; }
          if (!hasInboundMedia(request)) { notes.push("Image unavailable: relay_media_in was not negotiated."); continue; }
          try {
            // Normalization rejects malformed metadata but lets us defer local
            // size and type refusals until the issued photo ref has been counted.
            const item: InputMedia = { ...media, kind: video ? "video" : "photo", ref: media.ref };
            const checked = normalizeInputMediaDescriptor(item, request.features);
            const identity = identityOf(media);
            const previous = seen.get(media.ref);
            if (previous !== undefined && previous !== identity) throw new ExternalRelayError("malformed", 400);
            if (!video && previous === undefined) {
              if (toolImages >= MAX_TOOL_MEDIA_REFS) { notes.push(imageLimitNote); continue; }
              seen.set(media.ref, identity);
              toolImages++;
            }
            if (overflow) continue;
            if (checked.availability === "too_large") throw new ExternalRelayError("too_large", 413);
            if (checked.availability === "unsupported_type") throw new ExternalRelayError("unsupported_media_type", 415);
            if (Date.parse(media.expires_at!) <= now()) throw new ExternalRelayError("media_unavailable", 422);
            const outcome = outcomes.get(media.ref);
            if (outcome !== undefined) {
              if (availableFiles.has(media.ref) && !videoRefs.has(media.ref)) refs.push({ ref: media.ref, noteIndex: notes.length });
              notes.push(outcome ?? `${label} unavailable: download in progress.`);
              continue;
            }
            if (video) {
              if (toolVideos >= MAX_TOOL_MEDIA_REFS) { notes.push(`Video unavailable: maximum ${MAX_TOOL_MEDIA_REFS} tool videos per request.`); continue; }
              seen.set(media.ref, identity);
              toolVideos++;
            }
            if (bytes + media.byte_size! > maxInputMediaTotalBytes(request.features)) throw new ExternalRelayError("too_large", 413);
            expiry.set(media.ref, Date.parse(media.expires_at!)); bytes += media.byte_size!;
            const projection: MediaRequest = { request_id: request.request_id, lease_id: request.lease_id, features: request.features,
              input: { respond_to: "tool_result", conversation: [{ id: "tool_result", reply_to: null, media: [item] }], documents: [] } };
            outcomes.set(media.ref, null);
            const prepared = await prepareInboundMedia(relay, projection, runDir, options);
            if (disposed) { await prepared.dispose(); check(); }
            owned.push(prepared);
            check();
            files.push(...prepared.files);
            for (const file of prepared.files) {
              availableFiles.set(file.ref, file);
              if (video) {
                videoRefs.add(file.ref);
                const note = `Video downloaded: local_path=${JSON.stringify(file.path)}.`;
                outcomes.set(file.ref, note); notes.push(note);
                continue;
              }
              if (!frameRefs.has(file.ref)) seedRefs.add(file.ref);
              refs.push({ ref: file.ref, noteIndex: notes.length });
              const note = "Image attached.";
              outcomes.set(file.ref, note); notes.push(note);
            }
          } catch (error) {
            check();
            if (error instanceof ExternalRelayError && error.code === "lease_lost") throw error;
            if (overflow) continue;
            const note = `${label} unavailable: ${error instanceof ExternalRelayError && safeCauses.has(error.code) ? error.code : "download_failed"}.`;
            if (seen.get(media.ref) === identityOf(media) && outcomes.get(media.ref) == null) outcomes.set(media.ref, note);
            notes.push(note);
          }
        }
        if (candidates.length > MAX_TOOL_MEDIA_REFS)
          notes.push(`Additional images unavailable: image count exceeds ${MAX_TOOL_MEDIA_REFS} candidates per result.`);
        result.media_notes = notes;
      }
    },
    async images(results: readonly ToolProjection[]) {
      const images: Awaited<ReturnType<typeof previewImageContent>>[] = [];
      const included = new Map<string, number>();
      const projections: ToolProjection[] = results.map(result => ({ ...result, media_notes: result.media_notes?.slice(), media_images: [] }));
      for (const [position, original] of results.entries()) for (const { ref, noteIndex } of resultRefs.get(original) ?? []) {
        const result = projections[position]!;
        check();
        if ((expiry.get(ref) ?? 0) <= now()) { result.media_notes![noteIndex] = "Image unavailable: media_unavailable."; continue; }
        const prior = included.get(ref);
        if (prior !== undefined) { result.media_images!.push({ ref, image_index: prior }); continue; }
        if (images.length >= MAX_INPUT_MEDIA_REFS) {
          result.media_notes![noteIndex] = `Image preview omitted: maximum ${MAX_INPUT_MEDIA_REFS} previews per answer.`;
          continue;
        }
        try {
          let preview = previews.get(ref);
          if (!preview) {
            // Separate answers can preview both inbound and tool refs.
            if (previews.size >= MAX_INPUT_MEDIA_REFS) previews.delete(previews.keys().next().value!);
            preview = previewImageContent(availableFiles.get(ref)!, options.signal, check);
            previews.set(ref, preview);
          }
          const image = await preview;
          check();
          if ((expiry.get(ref) ?? 0) > now()) {
            const index = images.length; images.push(image); included.set(ref, index);
            result.media_images!.push({ ref, image_index: index });
          }
          else result.media_notes![noteIndex] = "Image unavailable: media_unavailable.";
        }
        catch { check(); result.media_notes![noteIndex] = "Image unavailable: preview_failed."; }
        check();
      }
      return { content: images, projections };
    },
    assertImages(projections: readonly ToolProjection[]) {
      check();
      for (const result of projections) for (const image of result.media_images ?? [])
        if ((expiry.get(image.ref) ?? 0) <= now()) throw new ExternalRelayError("media_unavailable", 422);
    },
    dispose() {
      return disposing ??= (async () => {
      disposed = true; lifetime.abort();
      await Promise.allSettled(pending.values());
      lateRefusals.clear();
      previews.clear(); seedRefs.clear(); frameRefs.clear(); videoRefs.clear(); availableFiles.clear(); seen.clear(); outcomes.clear(); expiry.clear(); files.length = 0;
      for (const prepared of owned.splice(0)) await prepared.dispose();
      })();
    },
  };
}
