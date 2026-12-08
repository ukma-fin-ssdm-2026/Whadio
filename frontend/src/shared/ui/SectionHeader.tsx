import { Box, Stack, Typography } from "@mui/material";
import type { ReactNode } from "react";

interface SectionHeaderProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  actionsBelowTitle?: boolean;
}

export function SectionHeader({
  title,
  description,
  actions,
  actionsBelowTitle = false,
}: SectionHeaderProps) {
  return (
    <Stack
      direction={actionsBelowTitle ? "column" : { xs: "column", md: "row" }}
      sx={{
        justifyContent: "space-between",
        alignItems: actionsBelowTitle ? "stretch" : { md: "center" },
        gap: 1.5,
      }}
    >
      <Box>
        <Typography variant="h2">{title}</Typography>
        {description && <Typography color="textSecondary">{description}</Typography>}
      </Box>
      {actions && (
        <Stack direction="row" sx={{ gap: 1, width: actionsBelowTitle ? "100%" : undefined }}>
          {actions}
        </Stack>
      )}
    </Stack>
  );
}
