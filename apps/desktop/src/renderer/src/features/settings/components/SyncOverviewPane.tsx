import React from 'react'
import { SyncOverviewPage } from '../SyncOverviewPage'

export const SyncOverviewPane: React.FC = () => {
  return (
    <div
      className="settings-pane settings-pane-full"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden'
      }}
    >
      <SyncOverviewPage />
    </div>
  )
}
