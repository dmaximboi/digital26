import { Moon, Sun } from "lucide-react";
import { useTheme } from "../theme/ThemeContext";

type Props = { compact?: boolean };

export function ThemeToggle({ compact = false }: Props) {
  const { theme, toggleTheme } = useTheme();
  const next = theme === "light" ? "dark" : "light";
  const Icon = theme === "light" ? Moon : Sun;

  return (
    <button
      type="button"
      className={`theme-toggle${compact ? " theme-toggle--compact" : ""}`}
      onClick={toggleTheme}
      aria-label={`Switch to ${next} mode`}
      aria-pressed={theme === "dark"}
      title={`Switch to ${next} mode`}
    >
      <span className="theme-toggle__icon" aria-hidden="true">
        <Icon size={18} strokeWidth={2.35} />
      </span>
      {!compact && <span>{theme === "light" ? "Dark mode" : "Light mode"}</span>}
    </button>
  );
}
