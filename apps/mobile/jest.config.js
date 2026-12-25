// Unit and component tests run under Node with the Expo preset's React Native
// mocks; no simulator, Xcode, or Expo Go is involved.
module.exports = {
  preset: "jest-expo/ios",
  // As in `metro.config.js`: the client package's own test copy of React must
  // never be the one its hooks run against here.
  moduleNameMapper: {
    "^react$": "<rootDir>/node_modules/react",
    "^react/(.*)$": "<rootDir>/node_modules/react/$1",
  },
  testMatch: ["<rootDir>/src/**/*.test.ts?(x)", "<rootDir>/config/**/*.test.ts"],
  // pnpm keeps packages under node_modules/.pnpm, so the preset's own pattern
  // would skip the React Native and Expo sources it means to compile.
  transformIgnorePatterns: [
    "node_modules/(?!(?:\\.pnpm/[^/]+/node_modules/)?((jest-)?react-native|@react-native(-community)?|expo(nent)?|@expo(nent)?/.*|expo-.*|@shopify/flash-list|standard-navigation))",
  ],
};
