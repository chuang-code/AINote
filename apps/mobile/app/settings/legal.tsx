import React from 'react'
import { ScrollView } from 'react-native'
import { PersonalLegalContent, personalLegalTitle, useNativeTheme } from '@baishou/ui/native'
import { StackScreenLayout } from '@/src/components/StackScreenLayout'
import { getStackScreenChrome } from '@/src/components/stackScreenChrome'

export default function LegalScreen() {
  const { colors, tokens } = useNativeTheme()
  return (
    <StackScreenLayout title={personalLegalTitle} {...getStackScreenChrome(colors)}>
      <ScrollView contentContainerStyle={{ padding: tokens.spacing.lg }}>
        <PersonalLegalContent />
      </ScrollView>
    </StackScreenLayout>
  )
}
