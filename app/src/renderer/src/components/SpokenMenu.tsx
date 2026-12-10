import { usePopoverPresence } from '../motion'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight } from './Icons'
import { WHISPER_LANGUAGES, pickableLanguages, spokenLanguageName, type Spoken } from '../../../shared/spoken'
import { language, t } from '../../../shared/i18n'
import { PopupLayer } from './PopupLayer'

/** the spoken language picked (none until it is read), and how to pick another: saved, and heard from the next words on */
export function useSpoken(): readonly [Spoken | undefined, (v: Spoken) => void] {
  const [spoken, setSpoken] = useState<Spoken>()
  useEffect(() => {
    // the note's menu and Settings both change it: read again when the window comes back
    const load = () => void window.yogurt.settings.get().then((p) => setSpoken(p.spoken)).catch(() => {})
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  return [spoken, (v) => { setSpoken(v); void window.yogurt.settings.setSpoken(v).catch(() => {}) }]
}

/** languages with a choice of their own beside English only (each has its own fast model on a Mac: asr/crisp.ts) */
const FEATURED: readonly Spoken[] = ['ja', 'yue']

/** The spoken language beside the transcript tools. */
export const SpokenMenu = () => <SpokenPicker state={useSpoken()} />

/**
 * The spoken language as a menu: English only (faster, nothing guessed) or Other language, which turns the menu into
 * the list to pick from, in the style of the one Ask picks meetings from: Auto (Yogurt hears which
 * language it is) and every language to pin instead, so none is guessed. Choosing counts for the recording going on
 * from its next words, and is remembered for the next ones. settings: the control in Settings, which opens downward.
 */
export function SpokenPicker({ state: [spoken, pick], settings = false, disabled = false }: { state: ReturnType<typeof useSpoken>; settings?: boolean; disabled?: boolean }) {
  const [open, setOpen] = useState<false | 'pointer' | 'keyboard'>(false)
  /** the list of languages is showing in place of the two choices */
  const [listing, setListing] = useState(false)
  /** the row the arrow keys are on, among Auto and the languages */
  const [active, setActive] = useState(0)
  /** just opened by a click: under the note the rows land beneath the pointer, and a double click must not pick one */
  const [still, setStill] = useState(false)
  const presence = usePopoverPresence(open)
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const ui = language()
  // Japanese and Cantonese are choices of their own above, so not in the list too
  const languages = useMemo(() => pickableLanguages(ui).filter((l) => !FEATURED.includes(l.code)), [ui])
  const rows: Array<{ code: Spoken; name: string }> = [{ code: 'multi', name: t('Auto') }, ...languages]

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])
  const mountMenu = useCallback((el: HTMLDivElement | null) => {
    menu.current = el
    if (!open || !el) return
    const q = (sel: string) => el.querySelector<HTMLElement>(sel)
    // the list, or the checked one of the two choices (one selector list would give whichever comes first on the page)
    ;(q('[role="listbox"]') ?? q('[role="menuitemradio"][aria-checked="true"]'))?.focus({ preventScroll: true })
    const on = q('[data-active]'), box = on?.parentElement
    if (on && box) box.scrollTop = on.offsetTop - box.offsetTop - (box.clientHeight - on.offsetHeight) / 2
  }, [open, listing])
  useEffect(() => { menu.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }) }, [active, listing])

  const choose = (v: Spoken) => { setOpen(false); button.current?.focus(); pick(v) }
  const list = (e: React.MouseEvent) => {
    if (e.detail > 0) { setStill(true); setTimeout(() => setStill(false), 400) }
    // on the one picked: Auto leads, then the languages
    setActive(languages.findIndex((l) => l.code === spoken) + 1); setListing(true)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') { setOpen(false); button.current?.focus({ preventScroll: true }); return }
    if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(e.key) || e.nativeEvent.isComposing) return
    if (listing) {
      e.preventDefault(); e.stopPropagation()
      if (e.key === 'Escape') setListing(false)
      else if (e.key === 'Enter') choose(rows[active].code)
      else if (e.key === 'Home' || e.key === 'End') setActive(e.key === 'Home' ? 0 : rows.length - 1)
      else setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
      return
    }
    if (e.key === 'Enter') return
    e.preventDefault()
    const choices = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
    const at = choices.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); button.current?.focus() }
    else if (e.key === 'ArrowDown') choices[(at + 1) % choices.length]?.focus()
    else if (e.key === 'ArrowUp') choices[(at - 1 + choices.length) % choices.length]?.focus()
    else if (e.key === 'Home') choices[0]?.focus()
    else choices.at(-1)?.focus()
  }

  if (!spoken) return null
  const picked = spoken === 'multi' ? t('Auto') : spokenLanguageName(spoken, ui)
  const name = spoken === 'en' ? t('English') : picked
  const row = 'workspace-menu-row'
  const tick = (on: boolean) => <Check size={15} aria-hidden="true" className={`ms-auto shrink-0 ${on ? '' : 'invisible'}`} />
  const about = t('Yogurt listens for the language being spoken. Pick it for meetings that are not in English.')
  const toggle = (e: React.MouseEvent) => { setListing(false); setOpen((o) => o ? false : e.detail > 0 ? 'pointer' : 'keyboard') }
  const anchor = 'end'
  return (
    <div ref={root} className={settings ? 'settings-select-wrap' : 'relative flex min-w-0 items-center'}>
      {settings
        ? <>
          <button ref={button} id="settings-spoken" data-testid="settings-spoken" aria-haspopup="menu" aria-expanded={!!open} aria-describedby="settings-spoken-description"
            onClick={toggle} disabled={disabled} className="settings-select truncate text-start">{name}</button>
          <ChevronDown size={14} aria-hidden="true" />
        </>
        : <button ref={button} data-testid="spoken-chip" aria-haspopup="menu" aria-expanded={!!open} title={t('Spoken language')}
          onClick={toggle} className="bar-btn flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs leading-5 text-muted hover:text-ink aria-expanded:text-ink">
          <span data-testid="spoken-name" className="truncate">{name}</span>
          <ChevronDown size={11} aria-hidden="true" className="shrink-0" />
        </button>}
      {presence.value && !listing && (
        <PopupLayer anchor={button} offset={4}>
        <div ref={mountMenu} data-testid="spoken-menu" {...presence.props} data-anchor={anchor} role="menu" aria-label={t('Spoken language')} onKeyDown={onKey}
          className="menu-entry workspace-menu">
          <button role="menuitemradio" aria-checked={spoken === 'en'} data-testid="spoken-en" onClick={() => choose('en')} className={row}>
            <span>{t('English')}</span>
            {tick(spoken === 'en')}
          </button>
          {FEATURED.map((code) => (
            <button key={code} role="menuitemradio" aria-checked={spoken === code} data-testid={`spoken-${code}`} onClick={() => choose(code)} className={row}>
              <span>{spokenLanguageName(code, ui)}</span>
              {tick(spoken === code)}
            </button>
          ))}
          <button role="menuitemradio" aria-checked={spoken !== 'en' && !FEATURED.includes(spoken)} aria-haspopup="listbox" data-testid="spoken-multi" title={about} onClick={list} className={`group ${row}`}>
            <span className="flex min-w-0 flex-col">
              <span>{t('Other language')}</span>
              <span className="flex items-center gap-1.5 text-xs text-muted">
                {spoken === 'en' || FEATURED.includes(spoken) ? t('{count} languages supported', { count: WHISPER_LANGUAGES }) : <span data-testid="spoken-picked" className="truncate">{picked}</span>}
              </span>
            </span>
            {/* one mark at the row's end: the tick when it is picked, which turns into the arrow while the row is pointed at or focused */}
            <span className="ms-auto grid shrink-0 place-items-center *:col-start-1 *:row-start-1">
              <Check size={15} aria-hidden="true" className={`group-hover:opacity-0 group-focus-visible:opacity-0 ${spoken !== 'en' && !FEATURED.includes(spoken) ? '' : 'invisible'}`} />
              <ChevronRight size={15} aria-hidden="true" className="text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 rtl:-scale-x-100" />
            </span>
          </button>
        </div>
        </PopupLayer>
      )}
      {presence.value && listing && (
        <PopupLayer anchor={button} offset={4}>
        <div ref={mountMenu} data-testid="spoken-menu" {...presence.props} data-anchor={anchor} onKeyDown={onKey} className="menu-entry workspace-menu">
          <div>
            <button type="button" tabIndex={-1} data-testid="spoken-back" className="workspace-menu-row workspace-menu-back" aria-label={t('Back')} onClick={() => setListing(false)}>
              <ChevronLeft size={14} aria-hidden="true" className="rtl:-scale-x-100" /><span>{t('Other language')}</span>
            </button>
            <div id="spoken-languages" data-testid="spoken-languages" role="listbox" tabIndex={-1} aria-label={t('Spoken language')} aria-activedescendant={`spoken-${rows[active].code}`} className={`workspace-menu-options h-52 focus-visible:outline-none ${still ? 'pointer-events-none' : ''}`}>
              {rows.map((l, i) => (
                <button type="button" key={l.code} id={`spoken-${l.code}`} role="option" className="workspace-menu-row" tabIndex={-1} aria-selected={spoken === l.code} data-active={active === i || undefined}
                  data-testid={l.code === 'multi' ? 'spoken-auto' : 'spoken-language'} data-code={l.code} onClick={() => choose(l.code)}>
                  <span>{l.name}{l.code === 'multi' && <small data-testid="spoken-auto-about" className="block truncate">{t('Detects the language as it changes')}</small>}</span>{spoken === l.code && <Check size={14} aria-hidden="true" />}
                </button>
              ))}
            </div>
          </div>
        </div>
        </PopupLayer>
      )}
    </div>
  )
}
