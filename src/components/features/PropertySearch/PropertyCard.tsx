import { useState } from "react";
import { useAnalytics, useFormatting } from "../../../hooks";
import type { Property } from "../../../types";
import { Badge } from "../../ui/Badge";
import { Card, CardBody, CardFooter, CardHeader } from "../../ui/Card";
import { Icon } from "../../ui/Icon";
import { ExpandButton } from "./components/ExpandButton";
import styles from "./PropertyCard.module.css";
import { PropertyDetails } from "./PropertyDetails";

/** "+11.1%" / "-3.0%" / "0.0%", or null when the earlier value is 0. */
export function formatValueChange(
	current: number,
	earlier: number,
): string | null {
	if (earlier === 0) return null;
	const pct = ((current - earlier) / earlier) * 100;
	const sign = pct > 0 ? "+" : "";
	return `${sign}${pct.toFixed(1)}%`;
}

interface PropertyCardProps {
	property: Property;
	defaultExpanded?: boolean;
}

export const PropertyCard = ({
	property,
	defaultExpanded = false,
}: PropertyCardProps) => {
	const { formatCurrency } = useFormatting();
	const { logPropertyView } = useAnalytics();
	const [isExpanded, setIsExpanded] = useState(defaultExpanded);
	const previous = property.earlier_years?.[0];
	const change = previous
		? formatValueChange(property.appraised_value, previous.appraised_value)
		: null;

	const handleToggleExpand = () => {
		if (!isExpanded) {
			logPropertyView(property.property_id, property.property_address);
		}
		setIsExpanded(!isExpanded);
	};

	return (
		<Card variant="elevated" className={styles.card}>
			<CardHeader>
				<div className={styles.header}>
					<h3 className={styles.owner}>{property.name}</h3>
					<Badge variant="info" size="sm">
						{property.prop_type}
					</Badge>
				</div>
			</CardHeader>

			<CardBody>
				<div className={styles.address}>
					<Icon name="location" size={14} />
					{property.property_address}
					{property.city && `, ${property.city}`}
				</div>

				<CardFooter className={styles.summary}>
					<div className={styles.detailItem}>
						<span className={styles.detailLabel}>
							Appraised Value{property.year ? ` (${property.year})` : ""}
						</span>
						<span className={styles.detailValue}>
							{formatCurrency(property.appraised_value)}
						</span>
					</div>

					{previous && (
						<div className={styles.detailItem}>
							<span className={styles.detailLabel}>{previous.year}</span>
							<span className={styles.detailValue}>
								{formatCurrency(previous.appraised_value)}
								{change && <span className={styles.change}> ({change})</span>}
							</span>
						</div>
					)}

					<div className={styles.expandButtonContainer}>
						<ExpandButton
							isExpanded={isExpanded}
							onToggle={handleToggleExpand}
							size="sm"
						/>
					</div>
				</CardFooter>

				<PropertyDetails property={property} isExpanded={isExpanded} />
			</CardBody>
		</Card>
	);
};
