"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import styles from "./AccountAvatar.module.css";

type Props = { userId: number; name: string };
const changed = "zhixu-avatar-changed";
const formats = ["image/jpeg", "image/png", "image/webp"];

async function requestAvatar(userId: number, method: "GET" | "POST" | "PUT" | "DELETE", file?: File, signal?: AbortSignal) {
  const headers = new Headers({ "X-Zhixu-Account": String(userId) });
  if (file) headers.set("Content-Type", file.type);
  const response = await fetch("/api/account/avatar", {
    method, headers, body: file, credentials: "same-origin", cache: "no-store", signal,
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || "头像操作失败，请稍后重试。");
  }
  if (method === "GET" || method === "POST") {
    if (response.status === 204 && method === "GET") return "";
    if (response.headers.get("content-type") !== "image/jpeg") throw new Error("头像预览失败，请重试。");
    return URL.createObjectURL(await response.blob());
  }
  return "";
}

function refreshAvatars() {
  window.dispatchEvent(new Event(changed));
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(changed);
    channel.postMessage("refresh");
    channel.close();
  }
}

// Windows only exchange a refresh signal. Each one must re-authenticate to fetch its own photo.
function useAvatar(userId: number) {
  const [photo, setPhoto] = useState({ id: userId, url: "", error: false });
  useEffect(() => {
    let current = "";
    let controller: AbortController | undefined;
    const reload = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void requestAvatar(userId, "GET", undefined, signal).then(url => {
        if (signal.aborted) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        if (current) URL.revokeObjectURL(current);
        current = url;
        setPhoto({ id: userId, url, error: false });
      }).catch(() => {
        if (!signal.aborted) setPhoto({ id: userId, url: "", error: true });
      });
    };
    reload();
    window.addEventListener(changed, reload);
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(changed) : null;
    channel?.addEventListener("message", reload);
    return () => {
      controller?.abort();
      window.removeEventListener(changed, reload);
      channel?.close();
      if (current) URL.revokeObjectURL(current);
    };
  }, [userId]);
  return photo.id === userId ? photo : { url: "", error: false };
}

function Portrait({ name, url }: { name: string; url: string }) {
  return <span className={styles.photo} aria-hidden="true">
    {url ? <Image unoptimized width={384} height={384} src={url} alt="" /> : Array.from(name)[0]}
  </span>;
}

export function AccountAvatar({ userId, name }: Props) {
  const { url } = useAvatar(userId);
  return <Portrait name={name} url={url} />;
}

export function AvatarEditor({ userId, name, detail }: Props & { detail: string }) {
  const { url, error: loadError } = useAvatar(userId);
  const picker = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ file: File; url: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => () => { if (draft) URL.revokeObjectURL(draft.url); }, [draft]);

  function cancel() {
    setConfirmRemove(false);
    setDraft(null);
    setNote("");
    setError("");
  }

  async function change(method: "POST" | "PUT" | "DELETE", file?: File) {
    if (operation.current) return;
    setNote("");
    setError("");
    if (file && (!formats.includes(file.type) || file.size < 1 || file.size > 5 * 1024 * 1024)) {
      setError("请选择不超过 5 MB 的静态 JPG、PNG 或 WebP 图片。");
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setBusy(method === "POST" ? "正在检查图片…" : "正在保存…");
    try {
      const preview = await requestAvatar(userId, method, file, controller.signal);
      if (controller.signal.aborted) {
        if (preview) URL.revokeObjectURL(preview);
        return;
      }
      if (method === "POST" && file) {
        setDraft({ file, url: preview });
        setNote("当前为预览，确认后请保存头像。");
      } else {
        cancel();
        setNote(method === "DELETE" ? "已恢复默认头像。" : "头像已保存。");
        refreshAvatars();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "头像操作失败，请重试。");
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy("");
    }
  }

  return <section className={styles.editor} aria-label="个人头像">
    <Portrait name={name} url={draft?.url || url} />
    <div className={styles.identity}>
      <strong>{name}</strong>
      <small>{detail}</small>
      <small>各公司共用此头像，仅本人可见。支持静态 JPG、PNG、WebP，最大 5 MB、1600 万像素。</small>
    </div>
    <div className={styles.controls} aria-busy={!!busy}>
      <input hidden ref={picker} type="file" aria-label="选择头像文件" accept={formats.join(",")}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void change("POST", file);
        }} />
      {confirmRemove ? <>
        <button type="button" disabled={!!busy} className={styles.remove} onClick={() => void change("DELETE")}>确认移除</button>
        <button type="button" disabled={!!busy} onClick={cancel}>取消</button>
      </> : draft ? <>
        <button type="button" disabled={!!busy} className={styles.save} onClick={() => void change("PUT", draft.file)}>保存头像</button>
        <button type="button" disabled={!!busy} onClick={cancel}>取消</button>
      </> : <>
        <button type="button" disabled={!!busy} onClick={() => picker.current?.click()}>{url ? "更换头像" : "上传头像"}</button>
        {url && <button type="button" disabled={!!busy} onClick={() => { cancel(); setConfirmRemove(true); }}>移除头像</button>}
      </>}
    </div>
    <div role="status" className={styles.status} data-error={!!error || loadError}>
      {busy || error || (confirmRemove ? "移除后将显示姓名首字。" : note) || (loadError && "头像加载失败，请刷新页面重试。")}
    </div>
  </section>;
}
