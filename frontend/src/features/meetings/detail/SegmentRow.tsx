import { Box, Button, Stack, Typography } from "@mui/material";
import type { ReactNode } from "react";
import { formatTimestamp } from "@/shared/lib/format";
import { speakerInitials } from "./segments";

interface SegmentRowProps {
  speaker: string;
  startSeconds: number;
  marker?: ReactNode;
  onSeek?: (seconds: number) => void;
  children: ReactNode;
}

export function SegmentRow({ speaker, startSeconds, marker, onSeek, children }: SegmentRowProps) {
  return (
    <Box
      sx={{
        display: "grid",
        gap: "0.55rem",
        pb: "1rem",
        borderBottom: 1,
        borderBottomColor: "divider",
      }}
    >
      <Stack direction="row" sx={{ gap: 1, alignItems: "center" }}>
        <Box
          sx={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flex: "0 0 auto",
            width: "1.8rem",
            height: "1.8rem",
            borderRadius: "50%",
            bgcolor: "tint.main",
            color: "tint.contrastText",
            font: "caption",
            lineHeight: 1,
          }}
        >
          {speakerInitials(speaker)}
        </Box>
        <Typography variant="subtitle1">{speaker}</Typography>
        {onSeek ? (
          <Button
            color="primary"
            size="small"
            onClick={() => onSeek(startSeconds)}
            aria-label={`Play from ${formatTimestamp(startSeconds)}`}
            sx={{ minWidth: 0, px: 0.5 }}
          >
            {formatTimestamp(startSeconds)}
          </Button>
        ) : (
          <Typography color="primary">{formatTimestamp(startSeconds)}</Typography>
        )}
        {marker}
      </Stack>
      {children}
    </Box>
  );
}
