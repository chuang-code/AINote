import { enablePersonalUiCopyOverlay } from '@baishou/shared'
import { IS_PERSONAL_BUILD } from '@/src/constants/personal-build-flag'

if (IS_PERSONAL_BUILD) {
  void enablePersonalUiCopyOverlay().catch((error) => {
    console.error('[mobile] failed to enable personal UI copy overlay', error)
  })
}
