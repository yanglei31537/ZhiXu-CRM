"use client";

import { useCallback } from "react";
import { openDesktopBusinessWindow } from "../../lib/desktop-window";

export function useChatWindow(companyId: number, userId: number) {
  return useCallback(async function launch(): Promise<boolean> {
    // Call the browser opener in the original click, before user activation expires.
    const result = await openDesktopBusinessWindow({ companyId, userId, target: { module: "chat" } });
    return result?.opened === true;
  }, [companyId, userId]);
}
