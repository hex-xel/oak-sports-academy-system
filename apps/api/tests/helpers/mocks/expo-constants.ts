/**
 * Test mock for expo-constants in Vitest Node environment.
 * Prevents Vitest from attempting to resolve expo-modules-core from the native Expo bundle.
 */
export default {
  expoConfig: {
    extra: {
      apiUrl: "https://api.example.test/api/v1",
    },
  },
};
