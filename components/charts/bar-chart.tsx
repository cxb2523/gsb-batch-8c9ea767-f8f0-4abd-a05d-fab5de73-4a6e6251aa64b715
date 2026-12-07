"use client"

import { useId } from "react"
import {
  Bar,
  BarChart as RechartsBarChart,
  CartesianGrid,
  Rectangle,
  XAxis,
  YAxis,
} from "recharts"

import { SeriesTooltip } from "@/components/charts/series-tooltip"
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
} from "@/components/ui/chart"
import {
  CATEGORY_KEY,
  buildChartConfig,
  formatCompactNumber,
  formatDateTick,
  formatPercentTick,
  getSeries,
  isDateAxis,
  toChartRows,
} from "@/lib/chart-data"
import { SERIES_STAGGER_MS, barRadius } from "@/lib/chart-style"
import type { ChartOptions, ParsedChartData } from "@/types/chart"

interface BarChartProps {
  data: ParsedChartData
  options?: ChartOptions
}

export function BarChart({ data, options }: BarChartProps) {
  const uid = useId().replace(/[^\w-]/g, "")
  const series = getSeries(data)
  const chartConfig = buildChartConfig(data, options?.customColors)
  const rows = toChartRows(data)
  const stackMode = options?.stackMode ?? "none"
  const stacked = stackMode !== "none"
  const dateAxis = isDateAxis(data)

  return (
    <ChartContainer config={chartConfig} className="aspect-auto h-[350px] w-full">
      <RechartsBarChart
        accessibilityLayer
        data={rows}
        barCategoryGap="30%"
        barGap={4}
        stackOffset={stackMode === "percent" ? "expand" : undefined}
      >
        <defs>
          {series.map(({ key }, index) => (
            <linearGradient key={key} id={`${uid}-fill-${index}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={`var(--color-${key})`} stopOpacity={1} />
              <stop offset="100%" stopColor={`var(--color-${key})`} stopOpacity={0.55} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid vertical={false} strokeDasharray="3 5" />
        <XAxis
          dataKey={CATEGORY_KEY}
          tickLine={false}
          axisLine={false}
          tickMargin={10}
          tickFormatter={dateAxis ? formatDateTick : undefined}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          width={40}
          tickFormatter={stackMode === "percent" ? formatPercentTick : formatCompactNumber}
        />
        <SeriesTooltip
          config={chartConfig}
          seriesCount={series.length}
          style={options?.tooltipStyle}
          dateAxis={dateAxis}
          cursor={{ fill: "var(--muted)", opacity: 0.6 }}
        />
        <ChartLegend content={<ChartLegendContent />} itemSorter={null} />
        {series.map(({ key }, index) => (
          <Bar
            key={key}
            dataKey={key}
            fill={`var(--color-${key})`}
            shape={(props) => <Rectangle {...props} fill={`url(#${uid}-fill-${index})`} />}
            radius={barRadius(index, series.length, stacked, false)}
            maxBarSize={stacked ? 48 : 36}
            stackId={stacked ? "stack" : undefined}
            animationBegin={index * SERIES_STAGGER_MS}
          />
        ))}
      </RechartsBarChart>
    </ChartContainer>
  )
}
