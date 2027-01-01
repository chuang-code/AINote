import React from 'react'
import { ArrowLeft, ExternalLink } from 'lucide-react'
import { legalLinks, legalNotices, legalTitle } from '../../shared/ainote-legal'

export function PersonalLegalPage({ onBack }: { onBack: () => void }) {
  return (
    <div className="about-sub-page-overlay">
      <div className="about-sub-page-appbar drag-region">
        <button
          type="button"
          aria-label="返回关于页面"
          className="about-sub-page-back no-drag"
          onClick={onBack}
        >
          <ArrowLeft size={24} />
        </button>
        <span className="about-sub-page-title">{legalTitle}</span>
      </div>
      <div className="about-sub-page-content no-drag">
        {legalNotices.map(([title, ...lines]) => (
          <section className="about-surface-card" key={title}>
            <div className="about-flat-section about-flat-section-only">
              <div className="about-license-title">{title}</div>
              {lines.map((line) => (
                <p key={line} className="about-diagnostic-desc">
                  {line}
                </p>
              ))}
            </div>
          </section>
        ))}
        <section className="about-surface-card">
          {legalLinks.map(([label, url]) => (
            <div key={url} className="about-flat-section">
              <button
                type="button"
                className="about-flat-link-row"
                onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
              >
                <span className="about-license-title">{label}</span>
                <ExternalLink size={18} className="about-flat-link-trailing" />
              </button>
            </div>
          ))}
        </section>
      </div>
    </div>
  )
}
