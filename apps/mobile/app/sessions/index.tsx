import { Redirect } from "expo-router";

/** The list lives at `/`; an older link to `/sessions` lands there. */
export default function SessionsIndex() {
  return <Redirect href="/" />;
}
