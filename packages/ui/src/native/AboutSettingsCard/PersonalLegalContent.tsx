import React from 'react'
import { Linking, Pressable, Text, View } from 'react-native'
import { legalLinks, legalNotices } from '../../shared/ainote-legal'
import { useNativeTheme } from '../theme'
import { mobileTypography } from '../../theme/tokens'

export function PersonalLegalContent() {
  const { colors, tokens } = useNativeTheme()
  const heading = {
    fontSize: mobileTypography.primary.fontSize,
    color: colors.textPrimary,
    fontWeight: '600'
  } as const
  const card = {
    gap: tokens.spacing.sm,
    backgroundColor: colors.bgSurface,
    borderRadius: tokens.radius.md,
    padding: tokens.spacing.md
  }
  return (
    <View style={{ gap: tokens.spacing.md }}>
      {legalNotices.map(([title, ...lines]) => (
        <View key={title} style={card}>
          <Text accessibilityRole="header" style={heading}>
            {title}
          </Text>
          {lines.map((line) => (
            <Text
              key={line}
              selectable
              style={{
                fontSize: mobileTypography.primary.fontSize,
                color: colors.textSecondary,
                lineHeight: 23
              }}
            >
              {line}
            </Text>
          ))}
        </View>
      ))}
      <View style={card}>
        {legalLinks.map(([label, url]) => (
          <Pressable
            key={url}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(url)}
            style={{ paddingVertical: tokens.spacing.sm }}
          >
            <Text style={heading}>{label} ↗</Text>
          </Pressable>
        ))}
      </View>
    </View>
  )
}
