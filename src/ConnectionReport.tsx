import { useState } from 'react'
import { Download, FileText } from 'lucide-react'
import type { RoomEngine } from './contract'
import { t } from './i18n'
import { CopyButton, Modal, type Notice } from './shared'

export function readConnectionReport(room: RoomEngine) {
  try {
    return room.diagnosticReport()
  } catch {
    // Diagnostics must never block teardown or fall back to an exception message.
    return ''
  }
}

function download(json: string, notice: Notice) {
  try {
    const link = document.createElement('a')
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    try {
      link.download = 'weavora-diagnostics.json'
      link.href = url
      link.click()
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
    }
  } catch {
    notice(t('无法导出文件，请复制诊断信息。'))
  }
}

type Props = { source: RoomEngine | string; notice: Notice }

export function ReportPreview({ source, notice }: Props) {
  // Copy and download exactly what the user reviewed, even as live stats change.
  const [json] = useState(() => (typeof source === 'string' ? source : readConnectionReport(source)))
  if (!json) return <p>{t('暂无可用的诊断报告。')}</p>
  return (
    <div className="report-preview">
      <p>
        {t('报告仅在本机生成，不会自动上传。不含 IP 地址、邀请、密码或聊天内容。')}
        {typeof source === 'string' && ' ' + t('连接失败后仅保留 5 分钟。')}
      </p>
      <textarea aria-label={t('脱敏诊断预览')} readOnly spellCheck={false} autoComplete="off" value={json} />
      <div className="row">
        <CopyButton label={t('复制诊断信息')} text={json} notice={notice} />
        <button type="button" className="btn" onClick={() => download(json, notice)}>
          <Download /> {t('导出 JSON')}
        </button>
      </div>
    </div>
  )
}

export function ConnectionReport({ source, notice, inline }: Props & { inline?: boolean }) {
  const [open, setOpen] = useState(false)
  const preview = open && <ReportPreview source={source} notice={notice} />
  return (
    <>
      <button
        type="button"
        className="link report-trigger"
        aria-expanded={inline ? open : undefined}
        aria-haspopup={inline ? undefined : 'dialog'}
        onClick={() => setOpen(!open)}
      >
        <FileText size={16} /> {t('连接诊断')}
      </button>
      {inline
        ? preview
        : open && (
            <Modal title={t('连接诊断')} wide close={() => setOpen(false)}>
              {preview}
            </Modal>
          )}
    </>
  )
}
