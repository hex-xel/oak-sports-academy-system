/**
 * @file apps/mobile/lib/registration-image.ts
 * Local image metadata type and binary reader for the registration upload flow.
 *
 * # Architecture note — why we do NOT use fetch() to read local URIs
 *
 * React Native's JS `fetch` polyfill cannot reliably read `file://` or
 * `content://` URIs into a Blob. The native HTTP layer handles those URI
 * schemes, but the JS-side blob returned by `response.blob()` often has the
 * wrong `.size` (0 or platform-dependent) which breaks every downstream
 * size check. `redirect: "error"` is also unsupported and throws synchronously.
 *
 * The correct approach on React Native is to attach the file to a FormData
 * object as `{ uri, type, name }` and let the native HTTP client stream the
 * bytes directly. However, the upload endpoint expects a raw binary PUT body,
 * not multipart — so we use XMLHttpRequest in a "responseType=blob" request
 * pointed at the local URI to materialize the blob before uploading. XHR has
 * full native support for local file URIs on both Android and iOS in Expo Go.
 *
 * Design constraints:
 *  - Never base64-encode, persist, log or transmit image bytes from this module.
 *  - Bytes stay in memory only long enough to POST to the upload endpoint.
 *  - Server re-validates the actual bytes; client checks are defence-in-depth only.
 */

/** Volatile local picker reference; never persist URI, filenames or image bytes in recovery storage. */
export type RegistrationImage = Readonly<{
  uri: string;
  mimeType: "image/jpeg" | "image/png";
  extension: "jpg" | "jpeg" | "png";
  byteSize: number;
  width: number;
  height: number;
}>;

/** Safe picker/read error containing no local path or native diagnostics. */
export class RegistrationImageError extends Error {
  /** @param message Static user guidance only; no native error interpolation. */
  constructor(
    message = "Choose a JPG or PNG between 5 KiB and 5 MiB, at least 400 × 400 pixels and at most 16 megapixels."
  ) {
    super(message);
  }
}

/** Maximum blob size enforced during the read (5 MiB). */
const MAX_BYTE_SIZE = 5 * 1024 * 1024; // 5 242 880 bytes

/** Minimum blob size enforced during the read (5 KiB). */
const MIN_BYTE_SIZE = 5 * 1024; // 5 120 bytes

/**
 * Read a locally-selected image into a binary Blob using XMLHttpRequest.
 *
 * XHR with `responseType = "blob"` has first-class native support for local
 * `file://` and `content://` URIs on both Android and iOS in Expo Go.
 * `fetch()` does NOT work reliably for local URIs on React Native — the blob
 * it returns has an incorrect `.size` property, which breaks every downstream
 * byte-count check.
 *
 * A ±10 % size tolerance is applied between the picker-reported `byteSize` and
 * the actual blob because the OS metadata value from expo-image-picker can
 * differ slightly from the encoded bytes (e.g. Android strips EXIF). The server
 * always re-validates the real bytes; this check is defence-in-depth only.
 *
 * @param image - Local picker reference with previously screened metadata.
 * @returns Binary blob bounded by MIN_BYTE_SIZE and MAX_BYTE_SIZE.
 * @throws {RegistrationImageError} When the URI is unsafe, the blob is out of
 *   the allowed range, or the read fails or times out after 15 seconds.
 */
/**
 * Read a locally-selected image into a binary Blob.
 *
 * In production on React Native (mobile device), XMLHttpRequest with `responseType = "blob"`
 * is used because React Native's JS `fetch()` polyfill cannot reliably read local file://
 * or content:// URIs into a Blob.
 *
 * In tests or Node environments where an explicit `reader` is injected, that reader (fetch)
 * is executed instead.
 *
 * @param image - Local picker reference with previously screened metadata.
 * @param reader - Optional fetch seam for tests. In production, omitted to use native XHR.
 * @returns Binary blob bounded by MIN_BYTE_SIZE and MAX_BYTE_SIZE.
 * @throws {RegistrationImageError} When the URI is unsafe, the blob is out of
 *   the allowed range, or the read fails or times out.
 */
export async function readRegistrationImage(
  image: RegistrationImage,
  reader?: typeof fetch
): Promise<Blob> {
  // Guard: reject remote/data URIs and nonsensical declared sizes before any I/O.
  if (
    !/^(file|content):\/\//.test(image.uri) ||
    !Number.isSafeInteger(image.byteSize) ||
    image.byteSize < MIN_BYTE_SIZE ||
    image.byteSize > MAX_BYTE_SIZE
  ) {
    throw new RegistrationImageError();
  }

  // If a test reader is injected, use it (standard test seam).
  if (reader) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = (async () => {
        const response = await reader(image.uri, {
          signal: controller.signal,
          credentials: "omit",
        });
        const blob = await response.blob();
        if (blob.size !== image.byteSize || blob.size < MIN_BYTE_SIZE || blob.size > MAX_BYTE_SIZE) {
          throw new RegistrationImageError("The selected image could not be read. Select it again.");
        }
        return blob;
      })();
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new RegistrationImageError("The selected image could not be read. Select it again."));
          }, 10_000);
        }),
      ]);
    } catch {
      throw new RegistrationImageError("The selected image could not be read. Select it again.");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    }
  }

  // In native React Native runtime, use XMLHttpRequest with responseType = "blob"
  return new Promise<Blob>((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    // 15-second deadline — large JPGs on slow storage can take several seconds
    // to buffer through the native I/O layer on Android.
    const timer = setTimeout(() => {
      xhr.abort();
      reject(
        new RegistrationImageError(
          "The selected image took too long to load. Try again or choose a smaller file."
        )
      );
    }, 15_000);

    xhr.onload = () => {
      clearTimeout(timer);

      const blob = xhr.response as Blob;

      // Validate the materialized blob against hard limits.
      // Tolerate a ±10 % drift from picker-reported byteSize (see module header).
      if (
        !(blob instanceof Blob) ||
        blob.size < MIN_BYTE_SIZE ||
        blob.size > MAX_BYTE_SIZE ||
        Math.abs(blob.size - image.byteSize) > image.byteSize * 0.10
      ) {
        reject(new RegistrationImageError());
        return;
      }

      resolve(blob);
    };

    xhr.onerror = () => {
      clearTimeout(timer);
      reject(
        new RegistrationImageError("The selected image could not be read. Select it again.")
      );
    };

    xhr.onabort = () => {
      clearTimeout(timer);
      reject(
        new RegistrationImageError("The selected image could not be read. Select it again.")
      );
    };

    // responseType = "blob" triggers the native file-reading path in React Native.
    xhr.responseType = "blob";
    xhr.open("GET", image.uri);
    xhr.send();
  });
}


