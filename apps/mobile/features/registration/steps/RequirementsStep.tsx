/**
 * @file apps/mobile/features/registration/steps/RequirementsStep.tsx
 * Step 5 — 2×2 photo and the front and back of a valid ID.
 *
 * Device selections remain local until final consent; the backend validates actual bytes.
 */

import React, { useEffect, useRef, useState } from "react";
import { Image, Text, StyleSheet, View } from "react-native";
import {
  Colors,
  Typography,
  Spacing,
} from "../../../constants/theme";
import { SectionCard } from "../components/SectionCard";
import { UploadTile } from "../components/UploadTile";
import { SelectField } from "../components/SelectField";
import { VALID_ID_OPTIONS } from "../types";
import type { StepProps } from "./step-props";
import { pickRegistrationImage } from "../image-picker";
import { readRegistrationImage, RegistrationImageError } from "../../../lib/registration-image";
import type { UploadSlot } from "../types";
import { TrialSlotPicker } from "../TrialSlotPicker";

/**
 * Document cards with local selection, cancellation and safe picker feedback.
 *
 * @param props - Draft, inline errors and update helpers from the wizard.
 * @returns Photo and front/back valid-ID cards.
 */
export const RequirementsStep: React.FC<StepProps & {
  onImageTileLayout: (slot: UploadSlot, tile: React.ElementRef<typeof View>) => void;
  registrationToken?: string | undefined;
}> = ({ draft, errors, update, clearError, busy, onImageTileLayout, registrationToken }) => {
  const [picking, setPicking] = useState<UploadSlot | null>(null);
  const photoTile = useRef<React.ElementRef<typeof View>>(null);
  const idTile = useRef<React.ElementRef<typeof View>>(null);
  const idBackTile = useRef<React.ElementRef<typeof View>>(null);
  const [pickerErrors, setPickerErrors] = useState<Partial<Record<UploadSlot, string>>>({});
  const active = useRef(true); const selecting = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const pick = async (slot: UploadSlot) => {
    if (busy || selecting.current) return;
    selecting.current = true; setPicking(slot);
    try {
      const image = await pickRegistrationImage();
      if (!active.current || !image) return;
      await readRegistrationImage(image);
      try { await Image.getSize(image.uri); }
      catch { throw new RegistrationImageError("This image could not be opened. Choose a readable JPG or PNG."); }
      if (!active.current) return;
      setPickerErrors(previous => ({ ...previous, [slot]: "" }));
      update(previous => ({ ...previous, uploads: { ...previous.uploads, [slot]: image } })); clearError(slot);
    } catch (error) {
      if (active.current) setPickerErrors(previous => ({ ...previous, [slot]: error instanceof RegistrationImageError
        ? error.message : "The image could not be selected. Please try again." }));
    } finally { selecting.current = false; if (active.current) setPicking(null); }
  };
  const description = (slot: UploadSlot) => {
    if (picking === slot) return "Checking selected image…";
    const image = draft.uploads[slot];
    return image ? `Selected locally · ${(image.byteSize / 1024 / 1024).toFixed(2)} MiB · ${image.width} × ${image.height}. Tap to replace.` :
      "JPG or PNG · 5 KiB–5 MiB · at least 400 × 400 pixels";
  };

  return (
    <>
      <TrialSlotPicker token={registrationToken} selected={draft.trialSlot} error={errors.trialSlot}
        disabled={Boolean(busy)} onChange={slot => {
          update(previous => ({ ...previous, trialSlot: slot })); clearError("trialSlot");
        }} />
      <SectionCard title="2×2 Photo">
        {/* selectedUri drives the tile's success state: thumbnail + green border */}
        <View ref={photoTile} collapsable={false} onLayout={() => {
          if (photoTile.current) onImageTileLayout("photo2x2", photoTile.current);
        }}>
          <UploadTile
            title={draft.uploads.photo2x2 ? "Change 2×2 Photo" : "Select 2×2 Photo"}
            description={description("photo2x2")}
            error={pickerErrors.photo2x2 || errors.photo2x2}
            onPress={() => { void pick("photo2x2"); }}
            disabled={Boolean(busy || picking)}
            selectedUri={draft.uploads.photo2x2?.uri}
          />
        </View>
      </SectionCard>

      <SectionCard title="Valid ID">
        <SelectField
          label="ID Type"
          placeholder="Select an ID type"
          value={draft.validIdType}
          options={VALID_ID_OPTIONS}
          onChange={(value) => {
            update((previous) => ({ ...previous, validIdType: value }));
            clearError("validId");
          }}
        />
        {/* selectedUri shows a thumbnail preview when the user has picked an ID photo */}
        <View ref={idTile} collapsable={false} onLayout={() => {
          if (idTile.current) onImageTileLayout("validId", idTile.current);
        }}>
          <UploadTile
            title={draft.uploads.validId ? "Change front of ID" : "Select front of ID"}
            description={description("validId")}
            error={pickerErrors.validId || errors.validId}
            onPress={() => { void pick("validId"); }}
            disabled={Boolean(busy || picking)}
            selectedUri={draft.uploads.validId?.uri}
          />
        </View>
        <View ref={idBackTile} collapsable={false} onLayout={() => {
          if (idBackTile.current) onImageTileLayout("validIdBack", idBackTile.current);
        }}>
          <UploadTile
            title={draft.uploads.validIdBack ? "Change back of ID" : "Select back of ID"}
            description={description("validIdBack")}
            error={pickerErrors.validIdBack || errors.validIdBack}
            onPress={() => { void pick("validIdBack"); }}
            disabled={Boolean(busy || picking)}
            selectedUri={draft.uploads.validIdBack?.uri}
          />
        </View>
        <Text style={styles.footnote}>
          Select a clear face photo and readable front and back ID images, up to 16 megapixels each. Files stay on this device until you accept all agreements and submit.
        </Text>
      </SectionCard>
    </>
  );
};

const styles = StyleSheet.create({
  footnote: {
    fontSize: Typography.fontSize.xs,
    lineHeight: Typography.lineHeight.normal,
    color: Colors.textSecondary,
    marginTop: Spacing.xs,
  },
});
