import { Redirect } from "expo-router";
import { lazy, Suspense } from "react";

// As in `gallery.tsx`: a release bundle carries none of this.
const GallerySheet = __DEV__ ? lazy(() => import("../../src/ui/dev/GallerySheet")) : null;

export default function GallerySheetRoute() {
  if (GallerySheet === null) {
    return <Redirect href="/" />;
  }
  return (
    <Suspense fallback={null}>
      <GallerySheet />
    </Suspense>
  );
}
