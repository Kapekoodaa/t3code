import { createFileRoute } from "@tanstack/react-router";
import { LiveDesktopPage } from "../components/desktop/LiveDesktopPage";

export const Route = createFileRoute("/_chat/desktop")({ component: LiveDesktopPage });
