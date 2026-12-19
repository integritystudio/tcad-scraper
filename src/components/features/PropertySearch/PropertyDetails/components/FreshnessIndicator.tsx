import { useMemo } from "react";
import { daysSince } from "../../../../../utils/formatters";
import { Badge } from "../../../../ui/Badge";
import styles from "./FreshnessIndicator.module.css";

interface FreshnessIndicatorProps {
	timestamp: string;
	thresholds?: {
		fresh: number;
		aging: number;
	};
	variant?: "dot" | "badge";
}

const DEFAULT_THRESHOLDS = {
	fresh: 7, // days
	aging: 30, // days
};

export const FreshnessIndicator = ({
	timestamp,
	thresholds = DEFAULT_THRESHOLDS,
	variant = "badge",
}: FreshnessIndicatorProps) => {
	const { status, label } = useMemo(() => {
		const diffDays = daysSince(timestamp);

		// The API's epochToISO returns "" for a zero or non-numeric epoch, which
		// makes diffDays NaN. Every comparison below is false for NaN, so without
		// this guard a missing date was labelled "Stale".
		if (Number.isNaN(diffDays)) {
			return { status: "unknown", label: "Unknown" };
		}
		if (diffDays <= thresholds.fresh) {
			return { status: "fresh", label: "Fresh" };
		} else if (diffDays <= thresholds.aging) {
			return { status: "aging", label: "Aging" };
		} else {
			return { status: "stale", label: "Stale" };
		}
	}, [timestamp, thresholds]);

	if (variant === "dot") {
		return (
			<span
				className={`${styles.dot} ${styles[status]}`}
				role="img"
				aria-label={`Data freshness: ${label}`}
				title={label}
			/>
		);
	}

	const badgeVariant =
		status === "fresh"
			? "success"
			: status === "aging"
				? "warning"
				: status === "stale"
					? "error"
					: "default";

	return (
		<Badge variant={badgeVariant} size="sm">
			{label}
		</Badge>
	);
};
