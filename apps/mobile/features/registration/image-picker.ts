import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import { RegistrationImageError, type RegistrationImage } from "../../lib/registration-image";

/**
 * Open the system photo picker for one local JPEG/PNG, without uploading or broad access.
 * @returns Screened local metadata, or null on cancellation (keep previous selection).
 * @throws Static safe guidance on unsupported format/size/geometry, unavailable metadata or access.
 * @remarks No camera permission, EXIF/base64 request, logging or persistent file copy. Server
 * T013 decoding remains authoritative. Expo SDK58 image-only library selection does not
 * need broad media-library permission: https://docs.expo.dev/versions/latest/sdk/imagepicker/
 */
export async function pickRegistrationImage(): Promise<RegistrationImage | null> {
  let result: ImagePicker.ImagePickerResult;
  // Android API 36 Photo Picker crashed with IllegalArgumentException: Key "3" was already used.
  try { result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsEditing: false,
    legacy: Platform.OS === "android",
    allowsMultipleSelection: false, base64: false, exif: false, quality: 1 }); }
  catch { throw new RegistrationImageError("Photos could not be opened. Check photo access in your phone settings and try again."); }
  if (result.canceled) return null;
  const asset = result.assets[0];
  const suffix = (asset?.fileName ?? asset?.uri ?? "").split(".").pop()?.toLowerCase();
  const extension = suffix === "png" || suffix === "jpg" || suffix === "jpeg" ? suffix : undefined;
  const mimeType = extension === "png" ? "image/png" : "image/jpeg";
  if (!asset || !/^(file|content):\/\//.test(asset.uri) || !extension ||
    (asset.mimeType && asset.mimeType !== mimeType) || !Number.isSafeInteger(asset.fileSize) ||
    !asset.fileSize || asset.fileSize < 5120 || asset.fileSize > 5242880 || !Number.isSafeInteger(asset.width) || !Number.isSafeInteger(asset.height) || asset.width < 400 || asset.height < 400 ||
    asset.width > 8192 || asset.height > 8192 || asset.width * asset.height > 16000000) throw new RegistrationImageError();
  return Object.freeze({ uri: asset.uri, mimeType, extension, byteSize: asset.fileSize, width: asset.width, height: asset.height });
}
