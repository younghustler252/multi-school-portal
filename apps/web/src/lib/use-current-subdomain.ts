"use client";

import { useSyncExternalStore } from "react";
import { currentDeployment, schoolSubdomainOf } from "./deployment";

const subscribe = () => () => {};
const getSnapshot = () => schoolSubdomainOf(window.location.hostname, currentDeployment());
const getServerSnapshot = (): string | null => null;

/** The school subdomain of the page being viewed (null on the platform, admin and custom-domain hosts). */
export function useCurrentSubdomain(): string | null {
	return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
