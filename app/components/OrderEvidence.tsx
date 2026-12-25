"use client";

import Image from "next/image";
import { ImagePlus, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import styles from "./OrderEvidence.module.css";

const maxPhotos = 4;
const MiB = 1024 * 1024;
const formats = ["image/jpeg", "image/png", "image/webp"];
type Photo = { src: string; label: string };
type DraftPhoto = { src: string; mime: string; size: number };

async function checkPreview(src: string) {
  const image = new window.Image();
  image.src = src;
  try { await image.decode(); }
  catch { throw new Error("图片无法解码，请检查图片是否完整。"); }
  if (image.naturalWidth * image.naturalHeight > 24_000_000 || Math.max(image.naturalWidth, image.naturalHeight) > 16384) {
    throw new Error("图片分辨率过高，请先缩小至 2400 万像素以内，长边不超过 16384 像素。");
  }
}

// Reject animation before rendering. Browser decoders may silently show only the first frame.
async function checkFormat(file: File) {
  const view = new DataView(await file.arrayBuffer());
  const animated = "请使用 JPG、PNG 或 WebP 静图，不能添加动图。";
  // Windows may not register a MIME type for WebP. In that case identify by content.
  const matches = (mime: string) => !file.type || file.type === mime;
  if (view.byteLength >= 12) {
    if (matches("image/jpeg") && view.getUint16(0) === 0xffd8 && view.getUint8(2) === 0xff && view.getUint16(view.byteLength - 2) === 0xffd9) return "image/jpeg";
    if (matches("image/png") && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
      for (let at = 8; at + 12 <= view.byteLength;) {
        const tag = view.getUint32(at + 4); // acTL, fcTL, fdAT
        if ([0x6163544c, 0x6663544c, 0x66644154].includes(tag)) throw new Error(animated);
        at += 12 + view.getUint32(at);
        if (tag === 0x49454e44 && at === view.byteLength) return "image/png"; // IEND
      }
    }
    if (matches("image/webp") && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250
        && view.getUint32(4, true) + 8 === view.byteLength) {
      if (view.byteLength >= 21 && view.getUint32(12) === 0x56503858 && (view.getUint8(20) & 2)) throw new Error(animated);
      return "image/webp";
    }
  }
  throw new Error("图片内容与格式不符，请重新导出为 JPG、PNG 或 WebP 静图。");
}

async function preparePhoto(file: File): Promise<DraftPhoto> {
  const mime = await checkFormat(file);
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string" && reader.result.startsWith("data:" + mime + ";base64,")) resolve(reader.result);
      else reject(new Error("图片读取失败，请重新选择。"));
    };
    reader.readAsDataURL(file.type ? file : file.slice(0, file.size, mime));
  });
  await checkPreview(src);
  return { mime, src, size: file.size };
}

export function useOrderEvidenceDraft(locked: boolean) {
  const picker = useRef<HTMLInputElement>(null);
  const reading = useRef(false);
  const [note, setNote] = useState("");
  const [photos, setPhotos] = useState<DraftPhoto[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [dragging, setDragging] = useState(false);

  async function add(files: File[]) {
    if (locked || reading.current || !files.length) return;
    if (photos.length + files.length > maxPhotos) return setError("客户订单图片最多 4 张。");
    if (files.some(file => file.type && !formats.includes(file.type))) return setError("只支持 JPG、PNG 或 WebP 静图。");
    if (files.some(file => !file.size || file.size > 8 * MiB)) return setError("请选择非空图片，单张不能超过 8 MiB。");
    if ([...photos, ...files].reduce((sum, file) => sum + file.size, 0) > 12 * MiB) return setError("图片合计不能超过 12 MiB。");
    reading.current = true;
    setPending(true);
    setError("");
    try {
      const added: DraftPhoto[] = [];
      for (const file of files) added.push(await preparePhoto(file));
      setPhotos(current => [...current, ...added]);
    } catch (reason) {
      setError(reason instanceof Error && !(reason instanceof DOMException) ? reason.message : "图片读取失败，请重新选择。");
    } finally {
      reading.current = false;
      setPending(false);
    }
  }

  // Use the same input change event for all three paths so the modal's unsaved-change guard sees each one.
  function transfer(files: File[]) {
    const input = picker.current;
    if (!input || locked || reading.current || !files.length) return;
    const selection = new DataTransfer();
    for (const file of files) selection.items.add(file);
    input.files = selection.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const formProps = {
    onPaste(event: ClipboardEvent<HTMLFormElement>) {
      const files = Array.from(event.clipboardData.files);
      if (!files.length) for (const item of event.clipboardData.items) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      transfer(files);
    },
    onDragOver(event: DragEvent<HTMLFormElement>) {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = locked || pending ? "none" : "copy";
      setDragging(!locked && !pending);
    },
    onDragLeave(event: DragEvent<HTMLFormElement>) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    },
    onDrop(event: DragEvent<HTMLFormElement>) {
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      transfer(Array.from(event.dataTransfer.files));
    },
  };

  function payload() {
    if (reading.current || pending) throw new Error("图片还在读取，请稍后保存。");
    if (error) throw new Error("请先处理未添加的订单图片。");
    if (!note.trim() && !photos.length) return {};
    const images = photos.map(({ mime, src }) => ({ mime, data: src.slice(src.indexOf(",") + 1) }));
    return { evidence: { note: note.trim(), images } };
  }

  const editor = <section className={styles.editor} aria-label="订单备注与图片" data-dragging={dragging}>
    <label className={styles.note}>
      <span>订单备注 <small>选填 · {note.length}/2000</small></span>
      <textarea aria-label="订单备注" rows={1} maxLength={2000} placeholder="填写整单说明，如包装或交货要求"
        value={note} onChange={event => setNote(event.target.value)} />
    </label>
    <div className={styles.upload} aria-busy={pending}>
      <div className={styles.heading}>
        <strong>客户订单图片</strong>
        <span role="status">{pending ? "正在读取图片…" : dragging ? "松开添加图片" : photos.length + "/4 张"}</span>
      </div>
      <div className={styles.row}>
        <input hidden ref={picker} type="file" aria-label="客户订单图片" accept={formats.join(",") + ",.jpg,.jpeg,.png,.webp"} multiple disabled={pending}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void add(files);
          }} />
        <button type="button" aria-label="选择客户订单图片" disabled={pending || photos.length >= maxPhotos} onClick={() => picker.current?.click()}>
          <ImagePlus size={15} />选择图片
        </button>
        <small>可拖入或粘贴 JPG、PNG、WebP 静图，单张 ≤ 8 MiB，合计 ≤ 12 MiB</small>
      </div>
    </div>
    {error && <div className={styles.warning} role="alert">本次图片未添加。{error}
      <button type="button" onClick={() => setError("")}>忽略本次选择</button>
    </div>}
    {!!photos.length && <Gallery photos={photos.map(({ src }, i) => ({ src, label: "客户订单图片 " + (i + 1) }))}
      pending={pending} remove={i => { setPhotos(current => current.filter((_, index) => index !== i)); setError(""); }} />}
  </section>;
  return { formProps, editor, payload, blocked: pending || !!error };
}

function Gallery({ photos, remove, pending }: { photos: Photo[]; remove?: (index: number) => void; pending?: boolean }) {
  const [active, setActive] = useState<number | null>(null);
  const selected = active === null ? null : photos[active];
  return <div className={styles.gallery} onKeyDown={event => {
    if (event.key === "Escape" && selected) { event.stopPropagation(); event.preventDefault(); setActive(null); }
  }}>
    <div className={styles.row}>
      {photos.map(({ src, label }, index) => <div className={styles.tile} key={label}>
        <button type="button" className={styles.thumb} aria-label={"放大" + label} aria-expanded={active === index}
          onClick={() => setActive(active === index ? null : index)}>
          <Image unoptimized width={88} height={60} src={src} alt={label} />
          <ZoomIn size={16} aria-hidden />
        </button>
        {remove && <button type="button" className={styles.remove} disabled={pending} aria-label={"移除" + label}
          data-dirty-action onClick={() => { setActive(null); remove(index); }}><X size={14} /></button>}
      </div>)}
    </div>
    {selected && <Preview key={selected.label} photo={selected} close={() => setActive(null)} />}
  </div>;
}

function Preview({ photo, close }: { photo: Photo; close: () => void }) {
  const [zoom, setZoom] = useState(100);
  const viewport = useRef<HTMLDivElement>(null);
  const previous = useRef(100);
  // Keep the same part of the document in view as the user zooms in on a line.
  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box) return;
    const ratio = zoom / previous.current;
    box.scrollLeft = (box.scrollLeft + box.clientWidth / 2) * ratio - box.clientWidth / 2;
    box.scrollTop = (box.scrollTop + box.clientHeight / 2) * ratio - box.clientHeight / 2;
    previous.current = zoom;
  }, [zoom]);
  return <div className={styles.preview} role="region" aria-label={photo.label + "预览"}>
    <div className={styles.row}>
      <strong>{photo.label}</strong>
      <button type="button" aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}><ZoomOut size={16} /></button>
      <span aria-live="polite">{zoom}%</span>
      <button type="button" aria-label="放大" disabled={zoom >= 400} onClick={() => setZoom(zoom + 25)}><ZoomIn size={16} /></button>
      <button type="button" onClick={() => setZoom(100)}>适宽</button>
      <button type="button" onClick={close}>关闭预览</button>
    </div>
    <div ref={viewport} className={styles.viewport} tabIndex={0} aria-label="滚动查看图片">
      <Image unoptimized width={1024} height={1024} src={photo.src} alt={photo.label + "放大图"}
        style={{ width: zoom + "%", height: "auto", maxWidth: "none" }} />
    </div>
  </div>;
}

export function OrderEvidence({ companyId, orderId }: { companyId: number; orderId: number }) {
  const url = "/api/orders/" + orderId + "/evidence?companyId=" + companyId;
  return <EvidenceReader key={url} url={url} review={false} />;
}

export function ReviewSourceImage({ companyId, taskId }: { companyId: number; taskId: string }) {
  const url = "/api/reviews/" + encodeURIComponent(taskId) + "/image?companyId=" + companyId;
  return <EvidenceReader key={url} url={url} review />;
}

async function load(url: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: "no-store", credentials: "same-origin", signal });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error === "string" ? body.error : "读取失败（" + response.status + "），请稍后重试。");
  }
  return response;
}

function EvidenceReader({ url, review }: { url: string; review: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    async function read() {
      let count = 1;
      if (!review) {
        const metadata = await (await load(url, signal)).json();
        if (typeof metadata?.note !== "string" || !Number.isInteger(metadata.count) || metadata.count < 0 || metadata.count > maxPhotos) {
          throw new Error("订单图片或备注信息不完整，请重新读取。");
        }
        if (signal.aborted) return;
        setNote(metadata.note);
        count = metadata.count;
      }
      const loaded: Photo[] = [];
      const failures: string[] = [];
      for (let i = 1; i <= count; i++) {
        const label = review ? "审核原图" : "客户订单图片 " + i;
        try {
          const response = await load(review ? url : url + "&image=" + i, signal);
          if (review && response.status === 204) return;
          if (response.headers.get("content-type")?.split(";")[0] !== "image/jpeg") throw new Error("未能获取有效的 JPG 图片。");
          const blob = await response.blob();
          if (signal.aborted) return;
          const src = URL.createObjectURL(blob);
          urls.push(src);
          await checkPreview(src);
          loaded.push({ src, label });
        } catch (reason) {
          if (signal.aborted) return;
          failures.push(label + "读取失败。" + (reason instanceof Error && !(reason instanceof TypeError) ? reason.message : "请检查网络后重试。"));
        }
        if (signal.aborted) return;
      }
      setPhotos(loaded);
      setError(failures.join(" "));
    }
    void read().catch(reason => {
      if (!signal.aborted) setError(reason instanceof Error && !(reason instanceof TypeError || reason instanceof SyntaxError) ? reason.message : "订单备注和图片读取失败，请稍后重试。");
    });
    return () => {
      controller.abort();
      for (const src of urls) URL.revokeObjectURL(src);
    };
  }, [url, review, attempt]);

  if (!note.trim() && !photos.length && !error) return null;
  return <section className={styles.details} aria-label={review ? "审核原图" : "订单备注与图片"}>
    {note.trim() && <div><strong>订单备注</strong><p>{note}</p></div>}
    {!!photos.length && <>
      <div className={styles.heading}><strong>{review ? "审核原图" : "客户订单图片"}</strong><small>{review ? "审核通过后自动附在订单备注中，点击图片可放大" : "点击图片放大，滚动查看明细"}</small></div>
      <Gallery photos={photos} />
    </>}
    {error && <div className={styles.warning} role="alert">{error}
      <button type="button" onClick={() => { setPhotos([]); setError(""); setAttempt(value => value + 1); }}>重新读取</button>
    </div>}
  </section>;
}
