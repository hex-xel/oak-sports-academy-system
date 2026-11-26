/**
 * @file apps/mobile/features/registration/components/UploadTile.tsx
 * Dashed document dropzone for the requirements step.
 *
 * Visual states (from sticker sheet "File Upload & Documents" section):
 *  - Empty:    gold dashed outline, muted fill, upload cloud glyph
 *  - Selected: forest-green solid outline, success-surface fill, checkmark glyph,
 *              thumbnail preview of the chosen image with file metadata below
 *  - Error:    red dashed outline, error-surface fill, error glyph
 *
 * The `selectedUri` prop drives the selected state; when provided the tile renders
 * an Image thumbnail so the user can confirm which file was chosen.
 */

import React from "react";
import { Pressable, View, Text, Image, StyleSheet } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  Colors,
  Typography,
  Spacing,
  RegistrationColors,
} from "../../../constants/theme";

export interface UploadTileProps {
  /** Bold action line, e.g. "Upload 2×2 Photo". */
  title: string;
  /** Format and content guidance / selected-file metadata under the title. */
  description: string;
  /** Inline error shown under the tile when the document is missing. */
  error?: string | undefined;
  /** Opens local image selection without uploading. */
  onPress: () => void;
  /** Block a second picker while selection/submission is pending. */
  disabled?: boolean;
  /**
   * Local file URI returned by the image picker.
   * When set the tile switches to its "selected" success state: solid green
   * border, success-surface background, checkmark icon, and a thumbnail image.
   */
  selectedUri?: string | undefined;
}

/**
 * Upload tile with empty, selected-success, and invalid states.
 *
 * The selected state renders a thumbnail preview of `selectedUri` so the user
 * immediately sees which file they picked. Tapping the tile in any state opens
 * the picker again (allowing replacement).
 *
 * @param props - Copy, optional error, press handler, and optional image URI.
 * @returns Pressable tile with contextual icon, optional thumbnail, and error line.
 */
export const UploadTile: React.FC<UploadTileProps> = ({
  title,
  description,
  error,
  onPress,
  disabled = false,
  selectedUri,
}) => {
  // Derive visual-state booleans so we keep the JSX readable
  const isSelected = Boolean(selectedUri);
  const hasError = Boolean(error && error.trim().length > 0);

  // Choose the icon to reflect the current state
  const iconName: React.ComponentProps<typeof Ionicons>["name"] = isSelected
    ? "checkmark-circle"       // success: file chosen
    : "cloud-upload-outline";  // neutral: waiting for selection

  // Icon colour follows the same priority as the border colour
  const iconColor = isSelected
    ? RegistrationColors.forest   // green checkmark when selected
    : hasError
      ? RegistrationColors.error  // red when validation error
      : RegistrationColors.navy;  // default navy

  return (
    <View style={styles.wrapper}>
      <Pressable
        onPress={onPress}
        disabled={disabled}
        accessibilityState={{ disabled }}
        style={({ pressed }) => [
          styles.tile,
          isSelected && styles.tileSelected,  // green solid border + surface
          hasError && !isSelected && styles.tileError,
          pressed && styles.tilePressed,
        ]}
        accessibilityRole="button"
        // Accessibility label reflects the selected state so screen readers
        // announce whether a file has already been chosen.
        accessibilityLabel={
          isSelected
            ? `${title}. File selected. ${description}`
            : `${title}. ${description}`
        }
        accessibilityHint={
          isSelected
            ? "File selected. Tap to choose a different file"
            : "Opens the device file picker"
        }
      >
        {/* Thumbnail preview — only shown after a file is selected.
            resizeMode="cover" fills the tile width while keeping aspect ratio. */}
        {isSelected && selectedUri ? (
          <Image
            source={{ uri: selectedUri }}
            style={styles.thumbnail}
            resizeMode="cover"
            accessibilityLabel="Preview of selected image"
          />
        ) : null}

        {/* Status icon */}
        <Ionicons name={iconName} size={26} color={iconColor} />

        {/* Action label */}
        <Text style={[styles.title, isSelected && styles.titleSelected, hasError && !isSelected && styles.titleError]}>
          {title}
        </Text>

        {/* File metadata or format hint */}
        <Text style={[styles.description, isSelected && styles.descriptionSelected]}>
          {description}
        </Text>
      </Pressable>

      {/* Validation error line rendered outside the pressable so it doesn't
          interfere with the tile's touch target */}
      {hasError ? (
        <Text
          style={styles.errorText}
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  wrapper: {
    marginBottom: Spacing.base,
  },
  // ── Empty / default state ───────────────────────────────────────────────
  tile: {
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    borderWidth: 1.5,
    borderStyle: "dashed",
    borderColor: RegistrationColors.gold,
    backgroundColor: RegistrationColors.uploadFill,
    paddingVertical: Spacing.lg,
    paddingHorizontal: Spacing.base,
    minHeight: 116,
    // Clip thumbnail to the rounded border
    overflow: "hidden",
  },
  // ── Selected / success state ────────────────────────────────────────────
  // Switches to a solid border so it reads as "complete" rather than "pending"
  tileSelected: {
    borderStyle: "solid",
    borderColor: RegistrationColors.forest,  // deep green success border
    backgroundColor: RegistrationColors.successSurface,
    // Taller than the empty state to accommodate the thumbnail
    minHeight: 180,
  },
  // ── Error state ─────────────────────────────────────────────────────────
  tileError: {
    borderColor: RegistrationColors.error,
    backgroundColor: RegistrationColors.errorSurface,
  },
  tilePressed: {
    opacity: 0.85,
  },
  // ── Thumbnail ───────────────────────────────────────────────────────────
  // Rendered at the top of the tile content, above the icon and labels.
  // Using alignSelf so it stretches edge-to-edge within the pressable.
  thumbnail: {
    width: "100%",
    height: 130,
    borderRadius: 8,
    marginBottom: Spacing.sm,
    // Slight border to separate the photo from the success surface
    borderWidth: 1,
    borderColor: RegistrationColors.forest,
  },
  // ── Labels ──────────────────────────────────────────────────────────────
  title: {
    marginTop: Spacing.sm,
    fontSize: Typography.fontSize.sm + 1,
    fontWeight: Typography.fontWeight.bold,
    color: RegistrationColors.navy,
    textAlign: "center",
  },
  titleSelected: {
    color: RegistrationColors.forest,  // green label to match success border
  },
  titleError: {
    color: RegistrationColors.error,
  },
  description: {
    marginTop: 2,
    fontSize: Typography.fontSize.xs,
    color: Colors.textSecondary,
    textAlign: "center",
  },
  // Slightly darker hint text when selected so it reads against the green surface
  descriptionSelected: {
    color: RegistrationColors.forest,
    opacity: 0.8,
  },
  errorText: {
    marginTop: Spacing.xs,
    fontSize: Typography.fontSize.xs,
    color: RegistrationColors.error,
  },
});
