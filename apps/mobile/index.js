/**
 * @file apps/mobile/index.js
 * Mobile application entry point for Metro bundler.
 * Ensures runtime polyfills are loaded before Expo Router's entry point initializes.
 */

import "./polyfill";
import "expo-router/entry";
