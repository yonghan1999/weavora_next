import { useMemo, useState } from 'react'
import { BookOpen } from 'lucide-react'
import guide from '../../QuickStart.html?raw'
import { locale, t, type Language } from '../i18n'
import { Modal } from '../shared'
import './playerGuide.css'

// Read the two bundled guides on demand. Only text and the small set of
// inline formatting below are rendered. No scripts, frames or remote pages.
function topicsFor(language: Language) {
  const doc = new DOMParser().parseFromString(guide, 'text/html')
  const section = doc.getElementById(language === 'en' ? 'en' : 'zh')!
  return Array.from(section.querySelectorAll('li, aside, details'), (topic) => ({
    title: topic.querySelector('summary, b')!.textContent,
    game: topic.hasAttribute('data-game'),
    paragraphs: Array.from(topic.querySelectorAll('p'), (paragraph, i) => (
      <p key={i}>
        {Array.from(paragraph.childNodes, (part, j) => {
          const text = part.textContent
          if (part.nodeName === 'STRONG') return <strong key={j}>{text}</strong>
          if (part.nodeName === 'CODE') return <code key={j}>{text}</code>
          if (part.nodeName === 'KBD') return <kbd key={j}>{text}</kbd>
          return text
        })}
      </p>
    )),
  }))
}

export function PlayerGuide({ playing, close }: { playing: boolean; close: () => void }) {
  const language = locale()
  const topics = useMemo(() => topicsFor(language), [language])
  const [index, select] = useState(() =>
    playing
      ? Math.max(
          0,
          topics.findIndex((item) => item.game),
        )
      : 0,
  )
  const current = topics[index]
  return (
    <Modal title={t('组队指南')} close={close} wide>
      <div className="player-guide">
        <nav aria-label={t('组队指南')}>
          {topics.map(({ title }, i) => (
            <button
              key={title}
              className={i === index ? 'on' : ''}
              aria-pressed={index === i}
              onClick={() => select(i)}
            >
              <span aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
              {title}
            </button>
          ))}
        </nav>
        <article key={index} tabIndex={0} aria-label={current.title} aria-live="polite">
          <BookOpen size={24} />
          <h3>{current.title}</h3>
          {current.paragraphs}
        </article>
      </div>
    </Modal>
  )
}
