/** The session route says whether it is in front, which is what ends dictation under a sheet. */
import { describe, expect, it, jest } from "@jest/globals";
import { act, screen } from "@testing-library/react-native";
import { router as navigation, Stack } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import { Text } from "react-native";
import SessionRoute from "../../app/sessions/[id]";

jest.mock("../screens/SessionScreen", () => {
  const { Text: MockText } = jest.requireActual<typeof import("react-native")>("react-native");
  return {
    SessionScreen: (props: { focused?: boolean }) => (
      <MockText>{props.focused === true ? "in front" : "covered"}</MockText>
    ),
  };
});

describe("the session route", () => {
  it("tells its screen when another route covers it, and when it is back in front", async () => {
    await renderRouter(
      {
        _layout: () => <Stack />,
        "sessions/[id]": SessionRoute,
        "sessions/[id]/menu": () => <Text>Menu</Text>,
      },
      { initialUrl: "/sessions/sess_1" },
    );
    expect(screen.getByText("in front")).toBeTruthy();
    await act(async () => navigation.push("/sessions/sess_1/menu"));
    expect(screen.getByText("covered", { includeHiddenElements: true })).toBeTruthy();
    await act(async () => navigation.back());
    expect(screen.getByText("in front")).toBeTruthy();
  });
});
