import { Redirect } from "expo-router";
import { lazy, Suspense } from "react";

// `__DEV__` is a constant in a release bundle, so the import below is never
// reached there and the gallery's module is not bundled at all.
const Gallery = __DEV__ ? lazy(() => import("../../src/ui/dev/Gallery")) : null;

export default function GalleryRoute() {
  if (Gallery === null) {
    return <Redirect href="/" />;
  }
  return (
    <Suspense fallback={null}>
      <Gallery />
    </Suspense>
  );
}
