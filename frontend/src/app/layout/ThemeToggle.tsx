import BrightnessAutoOutlinedIcon from "@mui/icons-material/BrightnessAutoOutlined";
import DarkModeOutlinedIcon from "@mui/icons-material/DarkModeOutlined";
import LightModeOutlinedIcon from "@mui/icons-material/LightModeOutlined";
import { IconButton, Tooltip } from "@mui/material";
import { useColorScheme } from "@mui/material/styles";

export function ThemeToggle() {
  const { mode, systemMode, setMode } = useColorScheme();
  const selectedMode = mode ?? "system";
  const effectiveMode = selectedMode === "system" ? systemMode : selectedMode;
  const nextMode =
    selectedMode === "system" ? "light" : selectedMode === "light" ? "dark" : "system";
  const nextLabel =
    nextMode === "system" ? "Use system theme" : `Switch to ${nextMode} theme`;
  const currentLabel = selectedMode === "system" ? "System theme" : `${selectedMode} theme`;

  return (
    <Tooltip title={`${currentLabel}. ${nextLabel}`} arrow>
      <IconButton
        size="small"
        aria-label={nextLabel}
        onClick={() => setMode(nextMode)}
      >
        {selectedMode === "system" ? (
          <BrightnessAutoOutlinedIcon fontSize="small" />
        ) : effectiveMode === "dark" ? (
          <DarkModeOutlinedIcon fontSize="small" />
        ) : (
          <LightModeOutlinedIcon fontSize="small" />
        )}
      </IconButton>
    </Tooltip>
  );
}
