import { CalendarClock, CheckCircle2, ClipboardList, MessageSquarePlus, Timer } from "lucide-react";
import type { Agenda, AgendaBucket, AgendaEntry } from "../../lib/crm-agenda";
import styles from "./CrmAgenda.module.css";

export type AgendaAction = "progress" | "complete" | "note";
const PERIODS: ReadonlyArray<[AgendaBucket, string]> = [
  ["all", "全部"], ["overdue", "已逾期"], ["today", "今天"], ["week", "未来 7 天"], ["later", "7 天以后"], ["unscheduled", "未排期"],
];

type Props = {
  agenda: Agenda | null;
  bucket: AgendaBucket;
  loading: boolean;
  hasSearch: boolean;
  canWrite: boolean;
  onBucket: (bucket: AgendaBucket) => void;
  onOpen: (entity: AgendaEntry["entity"], id: number, action?: AgendaAction) => void;
};

function relativeDue(row: AgendaEntry, today: string) {
  if (!row.dueDate) return "待安排";
  const days = (Date.parse(row.dueDate) - Date.parse(today)) / 86_400_000;
  if (days < 0) return `逾期 ${-days} 天`;
  return days === 0 ? "今天" : days === 1 ? "明天" : `${days} 天后`;
}

export default function CrmAgenda({ agenda, bucket, loading, hasSearch, canWrite, onBucket, onOpen }: Props) {
  return <section className={styles.agenda} aria-label="我的跟进日程" aria-busy={loading}>
    <div className={styles.caption}>
      <strong><CalendarClock size={16} />{agenda?.today || "跟进日程"} · 上海时间</strong>
      <span>{hasSearch ? "已按关键词筛选" : "只看我负责的未结束商机和未完成待办"} · 未来 7 天从明天算起</span>
    </div>
    <div className={styles.periods} role="group" aria-label="按日期筛选跟进">
      {PERIODS.map(([key, label]) => <button type="button" key={key} aria-pressed={key === bucket}
        onClick={() => onBucket(key)} data-period={key}>
        <span>{label}</span><strong>{agenda?.counts[key] ?? "—"}</strong>
      </button>)}
    </div>
    {loading ? <p role="status" className={styles.empty}>正在加载跟进日程…</p> : agenda && (
      agenda.rows.length ? <ul className={styles.records}>{agenda.rows.map(row => {
        const task = row.entity === "activity";
        return <li key={`${row.entity}:${row.id}`} className={styles.item}>
          <div className={styles.date} data-period={row.bucket}>
            <strong>{relativeDue(row, agenda.today)}</strong>
            {row.dueDate && <time dateTime={row.dueDate}>{row.dueDate}</time>}
          </div>
          <div className={styles.source}>
            <button type="button" className="button-link" onClick={() => onOpen(row.entity, row.id)}>{row.title}</button>
            <span>{task ? <ClipboardList size={13} /> : <Timer size={13} />}
              {task ? "待办" : "商机"} #{row.id}{row.customer && ` · ${row.customer}`}
            </span>
          </div>
          {canWrite && <div className={styles.actions}>
            {task
              ? <button type="button" className="secondary-btn" onClick={() => onOpen(row.entity, row.id, "complete")}><CheckCircle2 size={14} />完成任务</button>
              : <>
                <button type="button" className="button-link" onClick={() => onOpen(row.entity, row.id, "note")}><MessageSquarePlus size={14} />记跟进</button>
                <button type="button" className="secondary-btn" onClick={() => onOpen(row.entity, row.id, "progress")}><CalendarClock size={14} />安排跟进</button>
              </>}
          </div>}
        </li>;
      })}</ul> : <p role="status" className={styles.empty}>
        {hasSearch ? "没有匹配的跟进，请调整关键词或日期。" : bucket === "all" ? "目前没有待跟进商机或待办任务。" : "这个时段没有待跟进事项。"}
      </p>
    )}
  </section>;
}
