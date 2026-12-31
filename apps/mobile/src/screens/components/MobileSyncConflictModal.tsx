import React, { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { buildKeepBothContent, classifyConflictContent, type S3PendingItem } from '@baishou/shared'
import { Button, Modal } from '@baishou/ui/native'
import type { useNativeTheme } from '@baishou/ui/native'
import { mobileControlTokens, mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import { useBaishou } from '../../providers/BaishouProvider'
import { setMobileS3PendingItems } from '../../providers/useMobileS3Auto'
import type { MobileS3ConflictContents } from '../../services/mobile-s3-conflicts'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

/** 只有可安全按文本处理的对象才给正文裁决入口；删除冲突等不套用正文操作。 */
export function canResolveConflictText(item: S3PendingItem): boolean {
  if (item.category !== undefined && item.category !== 'conflict') return false
  return classifyConflictContent(item.path) !== 'binary'
}

export const MobileSyncConflictModal: React.FC<{
  item: S3PendingItem
  colors: ThemeColors
  onClose: () => void
}> = ({ item, colors, onClose }) => {
  const { t } = useTranslation()
  const { services } = useBaishou()
  const service = services?.incrementalSyncService
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [contents, setContents] = useState<MobileS3ConflictContents | null>(null)
  const [draft, setDraft] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    if (!service) return
    setLoading(true)
    setError(null)
    try {
      const next = await service.getS3ConflictContents(item.path)
      setContents(next)
      const keepBoth = buildKeepBothContent(item.path, next.local, next.remote)
      setDraft(keepBoth.text)
      setNotice(keepBoth.notice ?? null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [service, item.path])

  useEffect(() => {
    void load()
  }, [load])

  const save = useCallback(async () => {
    if (!service || !contents) return
    setSaving(true)
    try {
      await service.resolveS3Conflict(item.path, draft, {
        remoteTag: contents.remoteTag,
        remoteHash: contents.remoteHash,
        localHash: contents.localHash
      })
      setMobileS3PendingItems(await service.getS3PendingConflicts())
      onClose()
    } catch (e) {
      // 草稿原样留在输入框里，提示用户重新核对后再保存。
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [service, contents, item.path, draft, onClose])

  return (
    <Modal
      visible
      title={item.date ?? item.path}
      onClose={onClose}
      closeOnBackdropPress={false}
      contentMaxHeight={520}
    >
      <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
        <Text style={[styles.reason, { color: colors.textSecondary }]}>{item.reason}</Text>
        {loading ? <ActivityIndicator /> : null}
        {error ? <Text style={[styles.error, { color: colors.error }]}>{error}</Text> : null}
        {contents ? (
          <>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
              {t('data_sync.s3_conflict_local_label', '手机版本')}
            </Text>
            <Text style={[styles.preview, { color: colors.textSecondary }]}>{contents.local}</Text>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
              {t('data_sync.s3_conflict_remote_label', '云端版本')}
            </Text>
            <Text style={[styles.preview, { color: colors.textSecondary }]}>{contents.remote}</Text>
            <View style={styles.pickRow}>
              <Button variant="text" size="sm" onPress={() => setDraft(contents.local)}>
                {t('data_sync.s3_conflict_use_local', '采用手机版')}
              </Button>
              <Button variant="text" size="sm" onPress={() => setDraft(contents.remote)}>
                {t('data_sync.s3_conflict_use_remote', '采用云端版')}
              </Button>
              <Button
                variant="text"
                size="sm"
                onPress={() =>
                  setDraft(buildKeepBothContent(item.path, contents.local, contents.remote).text)
                }
              >
                {t('data_sync.s3_conflict_keep_both', '保留两版')}
              </Button>
            </View>
            {notice ? (
              <Text style={[styles.hint, { color: colors.textSecondary }]}>{notice}</Text>
            ) : null}
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
              {t('data_sync.s3_conflict_result_label', '保存后的内容（可编辑）')}
            </Text>
            <TextInput
              multiline
              value={draft}
              onChangeText={setDraft}
              style={[
                styles.editor,
                { color: colors.textPrimary, borderColor: colors.borderControl }
              ]}
            />
          </>
        ) : null}
      </ScrollView>
      <View style={styles.actions}>
        <Button variant="text" size="sm" onPress={onClose} disabled={saving}>
          {t('data_sync.s3_conflict_later', '稍后处理')}
        </Button>
        <Button
          variant="elevated"
          size="sm"
          onPress={() => void save()}
          isLoading={saving}
          disabled={!contents || saving}
        >
          {t('data_sync.s3_conflict_save', '保存并同步')}
        </Button>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  scroll: { maxHeight: 420 },
  reason: { fontSize: mobileTypography.caption.fontSize, marginBottom: sharedTokens.spacing.sm },
  error: { fontSize: mobileTypography.caption.fontSize, marginBottom: sharedTokens.spacing.sm },
  hint: { fontSize: mobileTypography.caption.fontSize, marginTop: sharedTokens.spacing.xs },
  sectionTitle: {
    fontSize: mobileTypography.secondary.fontSize,
    fontWeight: '600',
    marginTop: sharedTokens.spacing.sm
  },
  preview: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  pickRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: sharedTokens.spacing.xs,
    marginTop: sharedTokens.spacing.sm
  },
  editor: {
    minHeight: 120,
    maxHeight: 200,
    borderWidth: 1,
    borderRadius: sharedTokens.radius.md,
    padding: sharedTokens.spacing.sm,
    marginTop: sharedTokens.spacing.xs,
    textAlignVertical: 'top'
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: sharedTokens.spacing.sm,
    marginTop: sharedTokens.spacing.md,
    minHeight: mobileControlTokens.height
  }
})
